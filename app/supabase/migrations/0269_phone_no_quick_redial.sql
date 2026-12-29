-- =====================================================================
-- 0269_phone_no_quick_redial.sql: no call straight back after somebody hangs up in the interview
--
-- Before: a person who ended the call after consent was dialled again within minutes, up to three times.
-- Now, with the switch on:
--   * dropped before half way: no call the same day. The next one is an ordinary call on the next day;
--   * dropped at half way or later: one quick call, once per cycle. Not answered or dropped again: as above;
--   * nothing left to ask, also when the last answer is written after the hang-up: no call, the interview is scored.
-- Our own calls count in the three of phone_max_dials_per_cycle(), the quick one too. After the third the answers are
-- scored as a partial interview; until then the wait stands 30 days ahead, so a late scorer never causes a fourth
-- call. Calls the person places, books or asks for neither count nor wait.
-- "Call me now" in the chat, pressed in the last two minutes before a hang-up is reported, is kept and done once it is:
-- whatsapp_threads.tap_in_call_at. Any other such mark ends without a call.
--
-- The answers are kept: while the last call of a session is marked `quick` or `next_day` and we can still call, the
-- sweep leaves the session open (at most five days after the call, longer only for a booked slot), and the next call goes
-- on at the open question. On a later day the opening, with the recording notice, is spoken again.
--
-- SWITCH. phone_dial_rules.drop_quick_percent. Null, the default: nothing here acts, every function answers and writes
-- as before. On:
--   update screening_v2.phone_dial_rules set drop_quick_percent = 50, updated_at = now() where id;
-- 101 = on, with no quick call for anybody. Off: the same with null; it needs no deploy. Calls marked before the switch
-- went off keep their session, their opening and their end, so nobody is left waiting.
--
-- RE-DECLARED. Each body is its newest one byte for byte plus the lines between `▼ 0269 drop rule` and `▲ 0269 drop rule`
-- (a replaced line stands in its block as `-- was:`). m069-drop-rule-migration.test.ts cuts them out and compares.
--
-- ROLLBACK. The switch. The columns may stay.
-- =====================================================================

set local lock_timeout = '10s';

-- All three tables at once or none, and no waiting while one is held: a live call locks them in its own order (0256).
do $$
begin
  for i in 1..100 loop
    begin
      lock table screening_v2.phone_call_attempts, screening_v2.phone_dial_rules, screening_v2.whatsapp_threads in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      null;
    end;
    perform pg_sleep(0.1);
  end loop;
  raise exception '0269: the tables stayed busy for 10 seconds; nothing was changed, run it again';
end;
$$;

alter table screening_v2.phone_dial_rules add column if not exists drop_quick_percent integer null;
alter table screening_v2.phone_dial_rules drop constraint if exists chk_phone_dial_rules_drop_quick_percent;
alter table screening_v2.phone_dial_rules add constraint chk_phone_dial_rules_drop_quick_percent
  check (drop_quick_percent is null or drop_quick_percent between 1 and 101) not valid;
alter table screening_v2.phone_dial_rules validate constraint chk_phone_dial_rules_drop_quick_percent;

alter table screening_v2.phone_call_attempts add column if not exists drop_rule text null;
alter table screening_v2.phone_call_attempts drop constraint if exists chk_phone_attempts_drop_rule;
alter table screening_v2.phone_call_attempts add constraint chk_phone_attempts_drop_rule
  check (drop_rule is null or drop_rule in ('quick', 'next_day', 'done')) not valid;
alter table screening_v2.phone_call_attempts validate constraint chk_phone_attempts_drop_rule;

alter table screening_v2.whatsapp_threads add column if not exists tap_in_call_at timestamptz null;
create index if not exists idx_whatsapp_threads_tap_in_call
  on screening_v2.whatsapp_threads (tap_in_call_at) where tap_in_call_at is not null;

comment on column screening_v2.whatsapp_threads.tap_in_call_at is
  '0269: they asked for a call while we still took them to be in one. whatsapp_tap_followups does it if the hang-up is '
  'reported within two minutes, and clears it in any case. Null = nothing kept.';
comment on column screening_v2.phone_dial_rules.drop_quick_percent is
  '0269: a person who hangs up in the interview gets one quick call from this share of the questions on, and no quick '
  'call before it. 101 = never a quick call. Null = as before 0269.';
comment on column screening_v2.phone_call_attempts.drop_rule is
  '0269: what follows on this call: quick (one call within minutes), next_day (an ordinary call later, the session '
  'stays open) or done (no call, the answers are scored). Null = none of these.';

-- ── helpers: they only read, and take no row lock ────────────────────────────────────────────────

create or replace function screening_v2.phone_drop_quick_percent()
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select (select r.drop_quick_percent from screening_v2.phone_dial_rules r where r.id);
$$;

-- Where the interview stands: done (nothing left to ask), quick (the share is reached) or early. The position, not the
-- number of good answers. No session yet: early. A session that is over: null, nothing is left to decide.
create or replace function screening_v2.phone_drop_position(p_session_id uuid, p_percent integer)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case when p_session_id is null then 'early' else (
    select case when s.status <> 'in_progress' then null
                when coalesce(s.current_question_index, 0) >= p.question_count then 'done'
                when coalesce(s.current_question_index, 0)::bigint * 100 >= p_percent::bigint * p.question_count then 'quick'
                else 'early' end
      from screening_v2.call_sessions s
      left join screening_v2.phone_session_plans p on p.session_id = s.id
     where s.id = p_session_id) end;
$$;

-- Our own calls of one cycle that count in the three. Not: calls they placed, booked or asked for, a call that never got
-- out (no dial, or the line refused it), and p_except.
-- p_attempt_id counts by p_outcome: a call that is just ending, whose row does not have its outcome yet.
create or replace function screening_v2.phone_cycle_auto_dials(p_engagement_id uuid, p_attempt_id uuid default null, p_outcome text default null)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select count(*)::integer
    from screening_v2.phone_call_attempts a
    cross join lateral (select case when a.id = p_attempt_id then p_outcome else a.outcome_class end as outcome) o
   where a.engagement_id = p_engagement_id
     and a.kind in ('initial', 'no_answer_retry', 'reconnect')
     and a.requested_by is null
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
     and not (a.state = 'abandoned' and a.dial_started_at is null and a.answered_at is null)
     and o.outcome is distinct from 'provider_error'
     and not (coalesce(o.outcome in ('cancelled', 'window_closed'), false) and a.answered_at is null);
$$;

-- An earlier call of this session carries a mark: its answers are being collected over several calls.
create or replace function screening_v2.phone_drop_earlier(p_session_id uuid, p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.phone_call_attempts me
      join screening_v2.phone_call_attempts a on a.session_id = p_session_id and a.id <> me.id
     where me.id = p_attempt_id
       and a.drop_rule is not null
       and (a.admitted_at, a.attempt_seq) < (me.admitted_at, me.attempt_seq));
$$;

-- The session stays open: its last call is marked, somebody can still be called and a question is left. Bounded: five
-- days after that call, unless a slot is booked or a call is being placed right now.
create or replace function screening_v2.phone_drop_session_held(p_session_id uuid, p_attempt_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.phone_call_attempts a
      join screening_v2.call_sessions s on s.id = p_session_id and s.status = 'in_progress'
      join screening_v2.phone_engagements e on e.session_id = s.id and e.terminal_at is null
      left join screening_v2.candidates c on c.id = e.candidate_id
      left join screening_v2.phone_session_plans p on p.session_id = s.id
     where a.id = p_attempt_id
       and a.drop_rule in ('quick', 'next_day')
       and (p.question_count is null or coalesce(s.current_question_index, 0) < p.question_count)
       and not exists (select 1 from screening_v2.phone_suppressions x where x.candidate_id = e.candidate_id)
       and not exists (select 1 from screening_v2.phone_suppressions x
                        where x.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
       and (p_now < coalesce(a.ended_at, a.lease_expires_at) + interval '5 days'
            or e.state = 'dialing'
            or exists (select 1 from screening_v2.phone_appointments ap
                        where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed'))));
$$;

-- The recording of an interview that is kept for a later call, or whose later call is on or ended less than two hours
-- ago. It looks forgotten (the session is quiet since the first call), but the closing sweep ends that interview.
create or replace function screening_v2.phone_drop_recording_waits(p_session_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select screening_v2.phone_drop_session_held(p_session_id, a.id, p_now)
           or ((a.drop_rule is not null or screening_v2.phone_drop_earlier(p_session_id, a.id))
               and coalesce(a.ended_at, case when a.state = 'abandoned' then coalesce(a.lease_expires_at, a.admitted_at) end, p_now)
                   > p_now - interval '2 hours')
      from screening_v2.phone_call_attempts a
     where a.session_id = p_session_id
     order by a.admitted_at desc, a.attempt_seq desc
     limit 1), false);
$$;

-- The notice of an earlier day does not cover a call of today. False again once today's call is bound to the session.
-- Without a time the day is that of the newest call: the bot reads this after its call was let in, and no clock is needed.
create or replace function screening_v2.phone_session_gate_stale(p_session_id uuid, p_now timestamptz default null)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select a.drop_rule is not null and a.ist_date < screening_v2.phone_ist_date(coalesce(p_now, (
             select max(c.admitted_at) from screening_v2.phone_engagements e
               join screening_v2.phone_call_attempts c on c.engagement_id = e.id where e.session_id = p_session_id)))
           and (select s.status from screening_v2.call_sessions s where s.id = p_session_id) = 'in_progress'
      from screening_v2.phone_call_attempts a
     where a.session_id = p_session_id
     order by a.admitted_at desc, a.attempt_seq desc
     limit 1), false);
$$;

-- The last answer was written after the hang-up: nothing is left to ask, so the call it earned is not placed and the
-- interview is scored. Called where the answer is written, with the session locked; a screening that is busy at that
-- moment is passed by, and the hang-up being handled there waits for this answer (apply_phone_event).
create or replace function screening_v2.phone_drop_nothing_left(p_session_id uuid, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng uuid;
begin
  if not exists (select 1 from screening_v2.call_sessions s
                   join screening_v2.phone_session_plans p on p.session_id = s.id
                  where s.id = p_session_id and s.status = 'in_progress' and s.current_question_index >= p.question_count) then
    return;
  end if;
  select e.id into v_eng
    from screening_v2.phone_engagements e
   where e.session_id = p_session_id and e.terminal_at is null and e.state in ('eligible', 'scheduled', 'reconnecting')
   order by e.id
   limit 1
     for update skip locked;
  if not found then
    return;
  end if;
  update screening_v2.phone_call_attempts
     set drop_rule = 'done'
   where id = (select a.id from screening_v2.phone_call_attempts a
                where a.session_id = p_session_id
                order by a.admitted_at desc, a.attempt_seq desc
                limit 1)
     and state = 'ended' and drop_rule in ('quick', 'next_day');
  if not found then
    return;
  end if;
  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'engagement_cancelled', version = version + 1, updated_at = p_now
   where engagement_id = v_eng and status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state            = 'eligible',
         state_reason     = nullif(state_reason, 'call_now'),
         next_eligible_at = screening_v2.phone_next_window_open(
                              (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata') + interval '30 days',
         version          = version + 1,
         updated_at       = p_now
   where id = v_eng;
end;
$$;

-- They wait only because the last call broke off: a call they ask for goes out now, a time they name is taken. Never
-- while a call of ours that failed on the line is waiting for its next try.
create or replace function screening_v2.phone_drop_wait(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select e.state in ('eligible', 'awaiting_retry', 'scheduled') and e.terminal_at is null and e.next_eligible_at > p_now
           and exists (select 1 from screening_v2.call_sessions s where s.id = e.session_id and s.status = 'in_progress')
           and coalesce((select a.drop_rule in ('quick', 'next_day')
                           from screening_v2.phone_call_attempts a
                          where a.session_id = e.session_id
                          order by a.admitted_at desc, a.attempt_seq desc
                          limit 1), false)
           and not exists (select 1 from screening_v2.phone_call_attempts i
                            where i.engagement_id = e.id and i.kind <> 'inbound' and i.abandon_reason = 'infra_deferred'
                              and coalesce(i.ended_at, i.admitted_at) > p_now - interval '1 hour')
      from screening_v2.phone_engagements e
     where e.id = p_engagement_id), false);
$$;

-- Nothing left to ask, or the three calls are used: the interview waits only for its score, and no call follows.
create or replace function screening_v2.phone_drop_over(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select a.drop_rule = 'done'
      from screening_v2.phone_engagements e
      join screening_v2.phone_call_attempts a on a.engagement_id = e.id and a.session_id = e.session_id
     where e.id = p_engagement_id and e.terminal_at is null
     order by a.admitted_at desc, a.attempt_seq desc
     limit 1), false);
$$;

-- phone_attempt_score_suppression: 0114, line 1439.
create or replace function screening_v2.phone_attempt_score_suppression(
  p_attempt_id uuid
)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- First match wins; the order only decides the reported reason (any
  -- non-null answer suppresses).
  select case
    when p_attempt_id is null then null::text
    -- ▼ 0269 drop rule
    -- An earlier call of this session broke off and its answers were kept for this one: they are scored however this
    -- call ended. Not when the person said here that they are not interested or must not be called.
    when exists (
      select 1 from screening_v2.phone_call_attempts me
       where me.id = p_attempt_id
         and screening_v2.phone_drop_earlier(me.session_id, me.id))
     and not exists (
      select 1 from screening_v2.phone_call_events ev
       where ev.attempt_id = p_attempt_id
         and ev.event_type in ('candidate.not_interested', 'candidate.opt_out'))
      then null::text
    -- ▲ 0269 drop rule
    -- PR-B E4: this leg ended because the candidate CONFIRMED a voice
    -- callback (exact match on the attempt that booked it; never an
    -- engagement-level fallback).
    when exists (
      select 1 from screening_v2.phone_appointments ap
       where ap.confirmed_from_attempt_id = p_attempt_id)
      then 'callback_booked'
    -- C2-P1: the candidate asked in-call to be called back
    -- (callback.deferred_in_call ended the attempt as callback_deferred).
    when exists (
      select 1 from screening_v2.phone_call_attempts a
       where a.id = p_attempt_id
         and a.outcome_class = 'callback_deferred')
      then 'callback_deferred'
    -- C2-P3: a worker-DECLARED abort (explicit end-call, silence goodbye,
    -- malformed exchange) that the ledger APPLIED for this very attempt. An
    -- ignored abort, or the stranded sweep's attempt-less one, is not.
    when exists (
      select 1 from screening_v2.phone_call_events ev
       where ev.attempt_id = p_attempt_id
         and ev.source = 'internal'
         and ev.event_type = 'assessment.aborted'
         and ev.applied)
      then 'worker_aborted'
    else null::text
  end;
$$;

-- phone_session_callback_leg: 0168, line 1357.
create or replace function screening_v2.phone_session_callback_leg(
  p_session_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select (
             select a.kind
               from screening_v2.phone_call_attempts a
              where a.engagement_id = e.id
              order by a.admitted_at desc, a.attempt_seq desc
              limit 1
           ) = 'scheduled'
       and (
             select p.source
               from screening_v2.phone_appointments p
              where p.engagement_id = e.id and p.status = 'fulfilled'
              order by p.updated_at desc, p.id desc
              limit 1
           ) = 'candidate_voice'
      from screening_v2.phone_engagements e
     where e.session_id = p_session_id
     order by e.created_at desc, e.id desc
     limit 1
  ), false)
  -- ▼ 0269 drop rule
  -- Before a call of a later day on the same interview is bound: they know us, and hear the opening again.
  or screening_v2.phone_session_gate_stale(p_session_id)
  -- ▲ 0269 drop rule
$$;

-- get_phone_assessment_state: 0215, line 19.
create or replace function screening_v2.get_phone_assessment_state(
  p_session_id uuid
)
returns jsonb
language plpgsql
-- Deliberately NOT declared STABLE. `start_phone_assessment` calls this
-- immediately after inserting the plan row, and a STABLE function runs
-- against the CALLING query's snapshot — which would not yet include the
-- insert this very transaction just made, so a first leg would be told
-- its own plan was missing.
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_sess      screening_v2.call_sessions%rowtype;
  v_plan      screening_v2.phone_session_plans%rowtype;
  v_name      text;
  v_role      screening_v2.roles%rowtype;
  v_parsed    jsonb;
  v_completed jsonb;
  v_turns     jsonb;
  v_cursor    integer;
  v_next      text;
  v_scored    boolean;
  v_gate      boolean;
begin
  if p_session_id is null then
    return jsonb_build_object('status', 'unknown_session');
  end if;

  select * into v_sess from screening_v2.call_sessions where id = p_session_id;
  if not found then
    return jsonb_build_object('status', 'unknown_session');
  end if;

  select * into v_plan from screening_v2.phone_session_plans
   where session_id = p_session_id;
  if not found then
    return jsonb_build_object('status', 'plan_missing', 'session_status', v_sess.status);
  end if;

  select c.name, c.parsed
    into v_name, v_parsed
    from screening_v2.candidates c
   where c.id = v_sess.candidate_id;

  select r.*
    into v_role
    from screening_v2.roles r
   where r.id = v_sess.role_id;

  select coalesce(jsonb_agg(p.question_key order by p.question_index), '[]'::jsonb)
    into v_completed
    from screening_v2.phone_session_progress p
   where p.session_id = p_session_id;

  -- 0070: the resume context is the SCORED transcript only. Gate turns
  -- (`is_gate = true`) are the pre-consent greeting/consent exchange 0067
  -- captured separately; feeding them to the resuming leg's model is the
  -- cross-leg leak this migration closes. `coalesce(is_gate, false) = false`
  -- keeps legacy rows (written before 0067's column existed) in the resume
  -- context, exactly as they have always been.
  select coalesce(jsonb_agg(jsonb_build_object(
           'turn_index', t.turn_index, 'speaker', t.speaker, 'text', t.text)
           order by t.turn_index), '[]'::jsonb)
    into v_turns
    from screening_v2.transcript_turns t
   where t.session_id = p_session_id
     and coalesce(t.is_gate, false) = false;

  -- 0070: the durable-consent signal. TRUE once the gate has recorded its
  -- turns for this session, which is `commit_phone_gate_turns`' single side
  -- effect and therefore the proof that disclosure+consent already ran. A
  -- re-dispatched leg reads this to SKIP the disclosure instead of asking for
  -- consent a second time. It counts the gate rows UNFILTERED on purpose —
  -- those are the very rows excluded from the resume context above.
  select exists (
    select 1 from screening_v2.transcript_turns g
     where g.session_id = p_session_id and g.is_gate = true)
    into v_gate;
  -- ▼ 0269 drop rule
  -- Spoken again on a later day.
  if v_gate and screening_v2.phone_session_gate_stale(p_session_id) then
    v_gate := false;
  end if;
  -- ▲ 0269 drop rule

  v_cursor := greatest(coalesce(v_sess.current_question_index, 0), 0);
  if v_cursor < v_plan.question_count then
    v_next := v_plan.questions -> v_cursor ->> 'key';
  else
    v_next := null;
  end if;

  select exists (
    select 1 from screening_v2.assessments a
     where a.session_id = p_session_id and a.source = 'phone')
    into v_scored;

  return jsonb_build_object(
    'status', 'ok',
    'session_id', v_sess.id,
    'session_status', v_sess.status,
    'terminal_reason', v_sess.terminal_reason,
    'candidate_name', v_name,
    'role_title', v_role.title,
    -- 0215: PHONE_JD_MAX_CHARS. left() counts characters, the same unit the editor,
    -- the API and the phone worker count, so nothing is cut again downstream.
    'role_focus', left(v_role.jd, 1500),
    'role_required_skills', coalesce(v_role.required_skills, '[]'::jsonb),
    'interviewer_instructions', left(coalesce(v_role.interviewer_instructions, ''), 10000),
    'candidate_evidence', jsonb_build_object(
      'name', v_parsed -> 'name',
      'current_role', v_parsed -> 'current_role',
      'experience_years', v_parsed -> 'experience_years',
      'skills', v_parsed -> 'skills',
      'summary', left(coalesce(v_parsed ->> 'summary', ''), 500),
      'recent_role', v_parsed -> 'recent_role',
      'prior_roles', v_parsed -> 'prior_roles',
      'career_highlights', v_parsed -> 'career_highlights',
      'education', v_parsed -> 'education',
      'certifications', v_parsed -> 'certifications'
    ),
    'plan_source', v_plan.source,
    'question_count', v_plan.question_count,
    'questions', v_plan.questions,
    'cursor', v_cursor,
    'next_key', v_next,
    'completed_keys', v_completed,
    'turns', v_turns,
    'gate_recorded', v_gate,
    'assessment_exists', v_scored,
    'already_scored', v_sess.status = 'completed' and v_scored,
    'plan_complete', v_cursor >= v_plan.question_count
  );
end;
$$;

-- finalize_phone_partial_sessions: 0125, line 515.
create or replace function screening_v2.finalize_phone_partial_sessions(
  p_limit         integer     default 25,
  p_grace_seconds integer     default 180,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_limit    integer := greatest(1, least(coalesce(p_limit, 25), 200));
  v_grace    integer := greatest(30, least(coalesce(p_grace_seconds, 180), 7200));
  v_row      record;
  v_att      screening_v2.phone_call_attempts%rowtype;
  v_updated  integer;
  v_examined integer := 0;
  v_finalized integer := 0;
  v_skipped  integer := 0;
  v_total    integer;
  v_reason   text;
  v_has_assessment boolean;
  v_never_started  boolean;
  v_recording_present boolean;
  -- 0113 / E4: this leg ended because the candidate booked a callback.
  v_callback_booked boolean;
  -- ▼ 0114 C2/C7 declare
  -- C7: the candidate withdrew (opted_out / wrong_number engagement, or a
  -- recorded candidate.opt_out on this leg). C2: why this leg is withheld
  -- from scoring (phone_attempt_score_suppression), or null.
  v_withdrawn         boolean;
  v_withdrawn_state   text;
  v_withdrawn_skipped integer := 0;
  v_suppress          text;
  -- ▲ 0114 C2/C7 declare
  -- ▼ 0125 S02-4 declare
  -- S02-4: how long a PENDING RECONNECT may hold a session out of this sweep,
  -- measured from the end (or lapsed lease) of the session's latest bound
  -- leg. A named bound, not an open-ended wait: see the reconnect guard.
  v_reconnect_hold constant interval := interval '30 minutes';
  -- ▲ 0125 S02-4 declare
  v_sessions jsonb := '[]'::jsonb;
begin
  for v_row in
    select s.id as session_id,
           s.current_question_index as covered,
           s.recording_object_key,
           a.id            as attempt_id,
           -- 0095: reported so an operator reading the sweep's output can tie
           -- a finalized session to its engagement without a second query.
           -- Nothing ACTS on it — the draft that posted an engagement event
           -- from the caller is gone with edge #31.
           a.engagement_id as engagement_id,
           a.state         as attempt_state,
           a.outcome_class as attempt_outcome,
           a.ended_at      as attempt_ended_at,
           a.lease_expires_at
           -- ▼ 0125 S02-4 label columns
           -- S02-4: the leg's TEARDOWN EVIDENCE, read by the disconnect label
           -- below. Each is written only by a worker or egress that saw the
           -- leg end: a verified recording upload (0107 recording_ready), a
           -- completed egress OF THIS LEG, or the worker's observed SIP leave
           -- (0125 §1, stamped from /recording/complete). The egress ids
           -- tell a leg's own egress from the session's: 0062's projection
           -- copies the SESSION's egress id/status onto every bound attempt
           -- whose egress_id is NULL or equal, so a crashed reconnect leg
           -- would otherwise inherit the session's `complete`.
           , a.recording_ready   as attempt_recording_ready
           , a.egress_status     as attempt_egress_status
           , a.egress_id         as attempt_egress_id
           , s.recording_egress_id as session_egress_id
           , a.observed_ended_at as attempt_observed_ended_at
           -- ▲ 0125 S02-4 label columns
      from screening_v2.call_sessions s
      -- The LATEST attempt on this session decides whether the call is over.
      -- A session is adopted across a no-answer ladder, so join the newest by
      -- admitted_at rather than any row.
      join lateral (
        select att.*
          from screening_v2.phone_call_attempts att
         where att.session_id = s.id
         order by att.admitted_at desc
         limit 1
      ) a on true
     where s.mode = 'live'
       and s.started_at is not null
       -- Idempotency + no-re-score, in one predicate: a session that already
       -- carries a phone assessment is NEVER re-selected. This self-terminates
       -- the sweep for a scored session and makes a redundant enqueue
       -- impossible from the SQL side (belt to the dedup-key braces).
       and not exists (
         select 1 from screening_v2.assessments a2
          where a2.session_id = s.id and a2.source = 'phone'
       )
       -- The session must be ENDABLE-but-unscored. Either it is still
       -- `in_progress` (hangup / network drop / crash before 0071's reclaim),
       -- or it is the crash residue 0071 already terminalized to
       -- `expired`/`grace_timeout` (MP3 finalized, scoring never enqueued).
       and (
         s.status = 'in_progress'
         -- 0113 / E4: a callback leg is NEVER scored, so on this arm (which
         -- only an assessment row ever drains) it would be re-selected for
         -- ever and starve real partials out of the window. The in_progress
         -- arm keeps it: that transition is what promotes its MP3.
         or (s.status = 'expired' and s.terminal_reason = 'grace_timeout'
             -- ▼ 0114 C2/C7 expired arm
             -- C2: PR-B's callback_booked NOT EXISTS is generalised to the
             -- suppression (callback_booked is still its first answer): a
             -- deferred or worker-aborted leg is never scored either, so on
             -- this arm it too would be re-selected for ever.
             and screening_v2.phone_attempt_score_suppression(a.id) is null
             -- C7: a withdrawn leg is never scored; it is not selected here
             -- (the in_progress arm cancels it in the loop below).
             and not exists (
               select 1 from screening_v2.phone_engagements we
                where we.id = a.engagement_id
                  and we.state in ('opted_out','wrong_number'))
             and not exists (
               select 1 from screening_v2.phone_call_events ev
                where ev.attempt_id = a.id
                  and ev.event_type = 'candidate.opt_out')
             -- ▲ 0114 C2/C7 expired arm
             )
       )
       -- The call is genuinely over, not merely briefly quiet: the attempt is
       -- terminal with an ended_at, OR its lease lapsed in a live state (crash
       -- before reclaim), OR it is `abandoned` (reclaim's crash terminal) with
       -- an ended_at/lease past. In EVERY case the deciding instant must be
       -- older than the grace so a live leg that touched a moment ago is never
       -- taken.
       and (
         (a.state in ('ended','human','machine')
            and a.ended_at is not null
            and a.ended_at <= p_now - (v_grace * interval '1 second'))
         or
         (a.lease_expires_at is not null
            and a.lease_expires_at <= p_now - (v_grace * interval '1 second')
            and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
         or
         (a.state = 'abandoned'
            and coalesce(a.ended_at, a.lease_expires_at) is not null
            and coalesce(a.ended_at, a.lease_expires_at)
                  <= p_now - (v_grace * interval '1 second'))
       )
       -- ▼ 0125 S02-4 reconnect guard
       -- A RECONNECT IS STILL PENDING, so the call is not over. 9f60523d: the
       -- reconnect leg was reclaimed, the engagement was `dialing` the next
       -- reconnect, and this sweep completed and scored the session in the
       -- meantime ("Screened" on 0 of 5 answers). Skip the session while
       -- EITHER holds for the engagement bound to it:
       --   (a) it is `reconnecting` (a reconnect was granted) or `dialing`
       --       (one is being placed); or
       --   (b) it has a live attempt admitted AFTER the session's latest
       --       bound leg: a reconnect leg not yet bound to the session (0114
       --       C1-d binds only at consent.resumed or the drop race).
       -- Keyed on `session_id = s.id`, so an engagement that DETACHED this
       -- session (the C2-a callback deferral) never holds it.
       --
       -- WHY THE WHERE CLAUSE (0095's reasoning, 0114 above): a session this
       -- sweep selects but does not finish is re-selected on every pass, and
       -- with `limit` + `order by started_at asc` a handful of such rows
       -- starve every real partial out of the window. A held session is
       -- simply NOT SELECTED, so it costs no slot and cannot starve anyone.
       --
       -- TIME-BOUNDED, on BOTH arms (in_progress and expired/grace_timeout).
       -- The hold lapses v_reconnect_hold after the latest bound leg's end
       -- (or its lapsed lease). An engagement wedged in `reconnecting` or
       -- `dialing` therefore cannot keep a session out of scoring and the
       -- MP3 transition for ever: once the bound passes, the session is
       -- selected exactly as before 0125. The normal exit is the engagement
       -- leaving those states (a failed reconnect goes `eligible` within a
       -- minute); a consent.resumed reconnect binds its leg, which then
       -- becomes the latest bound leg and is live, so nothing is selected.
       --
       -- Known residue, NOT covered: a drop outside the IST window parks the
       -- engagement in `scheduled`/window_closed (a next-day reconnect).
       -- That is not a guarded state, so such a session still finalizes
       -- before the reconnect, as it did before 0125 (owner follow-up).
       and not (
         coalesce(a.ended_at, a.lease_expires_at) is not null
         and p_now < coalesce(a.ended_at, a.lease_expires_at) + v_reconnect_hold
         and exists (
           select 1 from screening_v2.phone_engagements re
            where re.session_id = s.id
              and (re.state in ('reconnecting','dialing')
                   or exists (
                     select 1 from screening_v2.phone_call_attempts na
                      where na.engagement_id = re.id
                        and na.id <> a.id
                        and na.admitted_at > a.admitted_at
                        and na.ended_at is null
                        and na.state in ('admitted','ringing','answered_unclassified',
                                         'human','machine'))))
       )
       -- ▲ 0125 S02-4 reconnect guard
       -- ▼ 0269 drop rule
       -- The interview goes on in a later call.
       and not screening_v2.phone_drop_session_held(s.id, a.id, p_now)
       -- ▲ 0269 drop rule
     order by s.started_at asc
     limit v_limit
     for update of s skip locked
  loop
    v_examined := v_examined + 1;
    -- ▼ 0269 drop rule
    -- An interview kept for another call: that call may be going out at this moment. The screening is taken first, so
    -- nothing is admitted to it while the interview is closed; busy or on a call, it is left for the next pass.
    if exists (select 1 from screening_v2.phone_call_attempts a
                 join screening_v2.phone_engagements e on e.id = a.engagement_id and e.session_id = v_row.session_id
                where a.id = v_row.attempt_id and a.drop_rule is not null) then
      perform 1 from screening_v2.phone_engagements e where e.id = v_row.engagement_id for update skip locked;
      if not found or exists (select 1 from screening_v2.phone_engagements e
                               where e.id = v_row.engagement_id and e.state in ('dialing', 'in_call')) then
        v_skipped := v_skipped + 1;
        continue;
      end if;
    end if;
    -- ▲ 0269 drop rule
    -- ▼ 0114 C7 withdrawn
    -- CHECKED FIRST (R9). A candidate who withdrew mid-call (or whose line
    -- was a wrong number) must never be completed and scored: the session
    -- is CANCELLED with the truthful reason, exactly as apply_phone_event's
    -- C7-b tail does, and it is not returned to the caller (no enqueue, no
    -- scorecard). Withdrawn = the engagement is opted_out / wrong_number, OR
    -- a `candidate.opt_out` was recorded on this leg (applied OR ignored:
    -- an opt-out that lost a race to the drop or the budget is still the
    -- candidate's word). Only an in_progress session moves; the expired arm
    -- never selects a withdrawn leg.
    select we.state into v_withdrawn_state
      from screening_v2.phone_engagements we
     where we.id = v_row.engagement_id;
    v_withdrawn := coalesce(v_withdrawn_state in ('opted_out','wrong_number'), false)
      or exists (
        select 1 from screening_v2.phone_call_events ev
         where ev.attempt_id = v_row.attempt_id
           and ev.event_type = 'candidate.opt_out');
    if v_withdrawn then
      update screening_v2.call_sessions s
         set status          = 'cancelled',
             terminal_reason = case when v_withdrawn_state = 'wrong_number'
                                    then 'wrong_number' else 'candidate_opt_out' end,
             ended_at        = coalesce(s.ended_at, p_now),
             updated_at      = p_now
       where s.id = v_row.session_id
         and s.status = 'in_progress';
      v_withdrawn_skipped := v_withdrawn_skipped + 1;
      v_withdrawn_state := null;
      continue;
    end if;
    v_withdrawn_state := null;
    -- ▲ 0114 C7 withdrawn

    -- Coverage: the cursor is the count of questions covered; the plan's
    -- question_count is the total. A session with no plan row yet (should not
    -- happen for a screening that started, but must not abort the sweep)
    -- reports total=null and is still scored.
    select p.question_count into v_total
      from screening_v2.phone_session_plans p
     where p.session_id = v_row.session_id;

    -- disconnect_reason (no PII, one of three fixed tokens):
    --   * 'candidate_hangup' — the attempt ended with outcome 'disconnected'
    --     (the deliberate-hangup path);
    --   * 'worker_crash' — the residue 0071's reclaim produced: the attempt is
    --     `abandoned` (reclaim nulls its outcome_class) or its lease expired in
    --     a live state without a terminal outcome. This is the mode where the
    --     session is already `expired`/`grace_timeout` (or was, before this
    --     sweep saw it) and the MP3 was finalized by reclaim, not by us;
    --   * 'disconnected' — any other genuine end (e.g. an `ended` attempt with
    --     a non-'disconnected' outcome).
    v_reason := case
      when v_row.attempt_outcome = 'disconnected' then 'candidate_hangup'
      when v_row.attempt_state = 'abandoned'
        or (v_row.lease_expires_at is not null
            and v_row.attempt_state in
                ('admitted','ringing','answered_unclassified','human','machine'))
        then 'worker_crash'
      else 'disconnected'
    end;
    -- ▼ 0125 S02-4 label
    -- A FOURTH token, 'unobserved_disconnect'. `worker_crash` claimed our
    -- side died, but the lease reclaim (or a lapsed lease) is also how a leg
    -- ends when the CANDIDATE hung up and nothing reported it (the reconnect
    -- leg's room was invisible to the reconciler before 0125 §2). When the
    -- leg shows teardown evidence (a verified recording upload, a completed
    -- egress, or an observed SIP leave), the worker was alive at the end, so
    -- the truthful label is "the line dropped and we did not observe it".
    -- It is NOT an infrastructure fault: the API grades it like any other
    -- non-crash disconnect (evidence.ts compares to worker_crash only, as
    -- does the 0114 §4 SQL grade mirror), so a 0-answer leg grades
    -- no_candidate_speech rather than infra_interrupted. worker_crash is
    -- kept only when there is no such evidence. No PII.
    -- The egress counts only when it is THIS leg's: the in-worker recorder's
    -- per-attempt id, or any egress id that is not the session's projected
    -- one (adversarial review, S02).
    if v_reason = 'worker_crash'
       and (coalesce(v_row.attempt_recording_ready, false)
            or (v_row.attempt_egress_status = 'complete'
                and v_row.attempt_egress_id is not null
                and (v_row.attempt_egress_id = 'EG_worker_' || v_row.attempt_id::text
                     or v_row.attempt_egress_id is distinct from v_row.session_egress_id))
            or v_row.attempt_observed_ended_at is not null) then
      v_reason := 'unobserved_disconnect';
    end if;
    -- ▲ 0125 S02-4 label

    -- ── 0095 / issue #286: DID A SCREENING ACTUALLY HAPPEN? ───────────
    -- The sweep already knew — it selects `covered` and reads the plan's
    -- `question_count` — and used neither to decide the terminal state, so
    -- "crashed after eight answers" and "hung up before asking anything"
    -- both landed on `completed` / `conversation_complete`.
    --
    -- The test is DIRECT evidence, not a coverage threshold: did the
    -- CANDIDATE ever say anything outside the gate?
    --
    -- Gate turns (identity, consent) are excluded because they are exactly
    -- what a never-started call DOES have. And the speaker filter is
    -- load-bearing: `commit_phone_item_turn` (0071:179) writes BOTH 'bot'
    -- and 'candidate' turns with is_gate = false, so testing for any
    -- non-gate turn would count the bot ASKING question one as evidence the
    -- candidate answered it. A call that died the instant Q1 was asked would
    -- then be a completed screening — the precise defect this migration
    -- exists to remove, reintroduced one turn later.
    --
    -- Keyed on the candidate it is also the SAFE direction for scoring: if
    -- the candidate contributed no non-gate turn there is, by construction,
    -- nothing to score, so skipping the enqueue can never cost a real
    -- scorecard. Any candidate answer at all — even one — takes the
    -- `completed` branch and scores exactly as it did before 0095.
    select not exists (
      select 1 from screening_v2.transcript_turns t
       where t.session_id = v_row.session_id
         and t.is_gate = false
         and t.speaker = 'candidate'
    ) into v_never_started;

    -- Already-present signals — reported, never gating. The caller's dedup key
    -- makes a redundant enqueue a no-op; the recording flag is for the log.
    select exists (
      select 1 from screening_v2.assessments a
       where a.session_id = v_row.session_id and a.source = 'phone'
    ) into v_has_assessment;
    v_recording_present := v_row.recording_object_key is not null;

    -- 0113 / E4: did this leg end because the candidate CONFIRMED a voice
    -- callback? An EXACT match on the attempt that booked it (unique index),
    -- any appointment status, and deliberately no engagement-level fallback:
    -- an unrelated appointment on the same engagement must never suppress a
    -- real screening's scorecard. The caller skips the scoring enqueue on it.
    select exists (
      select 1 from screening_v2.phone_appointments ap
       where ap.confirmed_from_attempt_id = v_row.attempt_id
    ) into v_callback_booked;
    -- ▼ 0114 C2 suppression
    -- C2: is this leg withheld from scoring? callback_booked (the E4 fact
    -- above), callback_deferred (the in-call deferral outcome) or
    -- worker_aborted (an applied internal assessment.aborted carrying this
    -- attempt id; the stranded sweep's abort carries none, so a DLQ replay
    -- of a stranded session still scores). The session transition below is
    -- UNCHANGED for a suppressed leg, so its MP3 still finalizes; the caller
    -- skips the scoring enqueue on `score_suppressed`.
    v_suppress := screening_v2.phone_attempt_score_suppression(v_row.attempt_id);
    -- ▲ 0114 C2 suppression
    -- ▼ 0269 drop rule
    -- Not withheld from scoring: the answers of the calls before this one count.
    if v_suppress is null and v_callback_booked then
      v_callback_booked := false;
    end if;
    -- ▲ 0269 drop rule

    -- Drive the session terminal, RE-VERIFYING under the lock that it is still
    -- in_progress (the unlocked-ish scan may have raced a live completion).
    -- The SAME transition the worker's happy path uses: completed /
    -- conversation_complete. It fires trg_enqueue_recording_finalize (0038) in
    -- THIS transaction and makes the session eligible for scoring. A row that
    -- is no longer in_progress is left untouched — this covers BOTH the
    -- idempotent re-run (a session already completed) AND the worker-crash
    -- residue this sweep also selects (`expired`/`grace_timeout`, MP3 already
    -- finalized by 0071's reclaim): re-transitioning `expired -> completed` is
    -- not a legal 0006 edge, so we deliberately leave it terminal and report
    -- `transitioned=false`. Its scoring is still owed and still returned below.
    -- ── THE SESSION TRANSITION IS UNCHANGED BY 0095 ───────────────────
    --
    -- An earlier draft drove a never-started session to `failed` /
    -- `screening_never_started`. Three reviews and the repo's own
    -- `phone_partial_finalize_assert.sql` all rejected it, and they were
    -- right. `never_started` is now REPORTED and never acted on here.
    --
    -- Why the status must not move:
    --   * THE SWEEP STARVES ITSELF. The selection admits
    --     `expired`/`grace_timeout` as well as `in_progress`, but this UPDATE
    --     is guarded `status = 'in_progress'`, so that arm is never
    --     re-stamped. It leaves the set only once an assessment row exists.
    --     Skipping the scoring enqueue for these sessions meant no row was
    --     ever written, so they were re-selected for ever — and with
    --     `limit 25` and `order by started_at asc`, 25 of them displace every
    --     REAL partial screening from the window. Those lose both the
    --     scorecard and the terminal transition that drives the MP3.
    --   * THE MP3 LOSES A RECOVERY PATH. The 0038 trigger and the sweeper do
    --     treat `failed` like `completed`, but the download route's
    --     on-demand finalize backstop is `status = 'completed'` only.
    --   * SCORING CHANGES FOR A CLASS THAT HAD IT. The crash-partial pair
    --     (`expired` + `grace_timeout`) is admitted by the eligibility gate,
    --     so such a session was scored before; withholding the enqueue takes
    --     that away without touching the gate, which is what made the change
    --     invisible.
    --   * THE EVIDENCE IS NOT SAFE TO ACT ON. The per-item transcript writer
    --     is fire-and-forget (`agent.py`, `asyncio.create_task`, never
    --     awaited, failures swallowed) and the boundary writer SUPPRESSES its
    --     own insert when any per-item row exists (0086). If the bot's write
    --     lands and the candidate's does not, a real screening reads as
    --     never-started. Good enough to REPORT; not good enough to withhold a
    --     scorecard or redirect a call on.
    --
    -- So the transition below is byte-for-byte what 0072 shipped: the SAME
    -- transition the worker's happy path uses. MP3 and scorecard generation
    -- are therefore untouched by this migration, which is the owner's
    -- explicit constraint.
    update screening_v2.call_sessions s
       set status          = 'completed',
           terminal_reason = 'conversation_complete',
           ended_at        = coalesce(s.ended_at, p_now),
           updated_at      = p_now
     where s.id = v_row.session_id
       and s.status = 'in_progress';
    get diagnostics v_updated = row_count;
    if v_updated = 1 then
      v_finalized := v_finalized + 1;
    else
      v_skipped := v_skipped + 1;
    end if;

    -- The selection is returned WHETHER OR NOT the transition landed on this
    -- pass, so the caller enqueues scoring independently of the transition.
    v_sessions := v_sessions || jsonb_build_object(
      'session_id',         v_row.session_id,
      'attempt_id',         v_row.attempt_id,
      'engagement_id',      v_row.engagement_id,
      'covered',            v_row.covered,
      'total',              v_total,
      'disconnect_reason',  v_reason,
      -- The caller reads this to decide whether to enqueue scoring at all.
      -- A never-started session has no non-gate turns; enqueuing it would DLQ
      -- against the eligibility guard and look like a scoring failure rather
      -- than a call that never happened.
      'never_started',      v_never_started,
      'transitioned',       v_updated = 1,
      'assessment_present', v_has_assessment,
      'recording_present',  v_recording_present,
      -- ▼ 0114 C2 suppression keys
      -- true = never scored (see suppress_reason); finalized for its MP3
      -- and transcript only. callback_booked below is kept verbatim.
      'score_suppressed',   v_suppress is not null,
      'suppress_reason',    v_suppress,
      -- ▲ 0114 C2 suppression keys
      -- 0113 / E4: true = a callback leg; finalized for its MP3 and
      -- transcript, but never scored, published or used to end the engagement.
      'callback_booked',    v_callback_booked);

    v_total := null;
  end loop;

  return jsonb_build_object(
    'status',        'ok',
    'examined',      v_examined,
    'finalized',     v_finalized,
    'skipped',       v_skipped,
    'limit',         v_limit,
    'grace_seconds', v_grace,
    -- ▼ 0114 C7 withdrawn key
    'withdrawn_skipped', v_withdrawn_skipped,
    -- ▲ 0114 C7 withdrawn key
    'sessions',      v_sessions);
end;
$$;

-- sweep_phone_stranded_recordings: 0071, line 657.
create or replace function screening_v2.sweep_phone_stranded_recordings(
  p_limit         integer     default 25,
  p_grace_seconds integer     default 7200,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_limit    integer := greatest(1, least(coalesce(p_limit, 25), 200));
  v_grace    integer := greatest(3600, least(coalesce(p_grace_seconds, 7200), 86400));
  v_row      record;
  v_updated  integer;
  v_examined integer := 0;
  v_finalized integer := 0;
  v_skipped  integer := 0;
begin
  for v_row in
    select s.id
      from screening_v2.call_sessions s
     where s.status = 'in_progress'
       and s.recording_egress_id is not null
       and s.recording_object_key is null
       and s.recording_egress_status = 'active'
       and s.recording_deleted_at is null
       and s.recording_revoked_at is null
       and coalesce(s.recording_quarantined, false) = false
       -- ▼ 0269 drop rule
       -- The interview goes on in a later call: the closing sweep ends it.
       and not screening_v2.phone_drop_recording_waits(s.id, p_now)
       -- ▲ 0269 drop rule
       -- The staleness bound: the LATER of the session's clocks must be older
       -- than the grace, so a session that a live leg touched a moment ago is
       -- never terminalized under it.
       and greatest(coalesce(s.updated_at, s.started_at), s.started_at)
           <= p_now - (v_grace * interval '1 second')
     order by s.updated_at asc nulls first
     limit v_limit
     for update skip locked
  loop
    v_examined := v_examined + 1;
    -- RE-VERIFY under the lock: the unlocked-ish scan may have raced a live
    -- completion. Only the exact stuck shape, still `in_progress`, is driven
    -- terminal — the transition fires trg_enqueue_recording_finalize (0038).
    update screening_v2.call_sessions s
       set status          = 'expired',
           terminal_reason = 'grace_timeout',
           ended_at        = coalesce(s.ended_at, p_now),
           updated_at      = p_now
     where s.id = v_row.id
       and s.status = 'in_progress'
       and s.recording_egress_id is not null
       and s.recording_object_key is null
       and s.recording_egress_status = 'active'
       and s.recording_deleted_at is null
       and s.recording_revoked_at is null
       -- ▼ 0269 drop rule
       -- The interview goes on in a later call: the closing sweep ends it.
       and not screening_v2.phone_drop_recording_waits(s.id, p_now)
       -- ▲ 0269 drop rule
       and coalesce(s.recording_quarantined, false) = false;
    get diagnostics v_updated = row_count;
    if v_updated = 1 then
      v_finalized := v_finalized + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'status',        'ok',
    'examined',      v_examined,
    'finalized',     v_finalized,
    'skipped',       v_skipped,
    'limit',         v_limit,
    'grace_seconds', v_grace);
end;
$$;

-- work_probe_phone: 0193, line 102.
create or replace function screening_v2.work_probe_phone(
  p_now    timestamptz default now(),
  p_params jsonb       default '{}'::jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
-- As work_probe (0192): every statement planned with this call's values, never a generic plan.
set plan_cache_mode = force_custom_plan
as $$
declare
  v_now        timestamptz := coalesce(p_now, now());
  -- The once-a-minute `full` probe (0192): only it reads the zero-answer heal scan (see below).
  v_full       boolean := coalesce(case when jsonb_typeof(p_params -> 'full') = 'boolean' then (p_params ->> 'full')::boolean end, false);
  v_params     jsonb := case when jsonb_typeof(p_params) = 'object' then p_params else '{}'::jsonb end;
  -- The pass reads list_phone_due (PHONE_DUE_READ_MODE=dialable) when 1, today's due read otherwise.
  v_dialable   boolean := case when jsonb_typeof(v_params -> 'phone_due_dialable') = 'number'
                            then (v_params ->> 'phone_due_dialable')::numeric = 1 else false end;
  -- The M017 hold (ASHBY_PHONE_PARSING_ENABLED off): the due read drops phone_parsing rows.
  v_hold       boolean := case when jsonb_typeof(v_params -> 'phone_exclude_phone_parsing') = 'number'
                            then (v_params ->> 'phone_exclude_phone_parsing')::numeric = 1 else false end;
  -- PHONE_RECONNECT_BACKOFF_SECONDS (default 120); the reader floors it, list_phone_due clamps at 0.
  v_backoff    integer := greatest(0, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconnect_backoff_seconds') = 'number'
                            then floor((v_params ->> 'phone_reconnect_backoff_seconds')::numeric) end, 120), 86400))::integer;
  -- PHONE_PARTIAL_FINALIZE_GRACE_SEC (default 180), clamped as finalize_phone_partial_sessions clamps it.
  v_pf_grace   integer := greatest(30, least(coalesce(case when jsonb_typeof(v_params -> 'phone_partial_finalize_grace_seconds') = 'number'
                            then (v_params ->> 'phone_partial_finalize_grace_seconds')::numeric end, 180), 7200))::integer;
  -- The reconcile read's window (reconciliation.ts): min age 60..900 (default 2 x the 45 s ring
  -- timeout), lookback 900..86400 (default 21600).
  v_rc_min     integer := greatest(60, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconcile_min_age_seconds') = 'number'
                            then (v_params ->> 'phone_reconcile_min_age_seconds')::numeric end, 90), 900))::integer;
  v_rc_back    integer := greatest(900, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconcile_lookback_seconds') = 'number'
                            then (v_params ->> 'phone_reconcile_lookback_seconds')::numeric end, 21600), 86400))::integer;
  -- The graces the API leaves to each function's default (stores.ts passes none, or 900).
  v_orphan_grace  constant integer := 14400;  -- sweep_phone_orphan_sessions: greatest(900, least(coalesce(null, 14400), 345600))
  v_strand_grace  constant integer := 900;    -- sweep_phone_stranded_sessions: greatest(60, least(coalesce(900, 900), 86400))
  v_rec_grace     constant integer := 7200;   -- sweep_phone_stranded_recordings: greatest(3600, least(coalesce(7200, 7200), 86400))
  v_exp_grace     constant integer := 900;    -- expire_phone_appointments: p_grace_seconds 900 (stores.ts)
  v_halted_at    timestamptz;
  v_halt_reason  text;
  v_ctl_updated  timestamptz;
  v_ctl_found    boolean;
  v_halted       boolean;
  v_ctl_at       timestamptz;
  v_gate_eng     uuid;
  v_gate         boolean;
  v_due          boolean;
  v_reclaim      boolean;
  v_expire       boolean;
  v_dayroll      boolean;
  v_sameday      boolean;
  v_orphan       boolean;
  v_stranded     boolean;
  v_heal_since   timestamptz;
  v_recstrand    boolean;
  v_partial      boolean;
  v_live         boolean;
begin
  -- ── The halt switch, read and reported exactly as phone_due_gate (0186) reads it ─────────────
  select halted_at, halt_reason, updated_at into v_halted_at, v_halt_reason, v_ctl_updated
    from screening_v2.phone_control where control_key = 'default';
  v_ctl_found := found;
  -- A missing singleton is halted (halt_unreadable): never "running".
  v_halted := (not v_ctl_found) or v_halted_at is not null;

  -- ── The one active test gate, selected as phone_due_gate (0186) selects it ───────────────────
  select g.engagement_id into v_gate_eng
    from screening_v2.phone_test_gates g
   where g.consumed_at is null
     and g.expires_at > v_now
   order by g.expires_at asc
   limit 1;
  v_gate := found;

  -- ── due_exists ───────────────────────────────────────────────────────────────────────────────
  -- Today's due read (read.ts readDueBatch, both batches; under a gate, its one engagement):
  -- terminal_at null, a due state, the clock filter (a reconnect is due `backoff` after its
  -- updated_at, anything else at next_eligible_at), the M017 hold on the ordinary batch (never on a
  -- reconnect); plus the pass's own appointment gate (due-loop.ts: a scheduled row is offered only
  -- once its live appointment has started), so a booked slot still ahead does not wake it.
  v_due := exists (
    select 1
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where e.terminal_at is null
       and e.state in ('eligible', 'reconnecting', 'scheduled')
       and (not v_gate or e.id = v_gate_eng)
       and case when e.state = 'reconnecting'
                then e.updated_at <= v_now - make_interval(secs => v_backoff)
                else e.next_eligible_at is null or e.next_eligible_at <= v_now end
       and (not v_hold or e.state = 'reconnecting' or l.intake_type <> 'phone_parsing')
       and (e.state <> 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments a
               where a.engagement_id = e.id
                 and a.status in ('scheduled', 'confirmed')
                 and a.starts_at <= v_now)));
  -- PHONE_DUE_READ_MODE=dialable (no test gate: under a gate the pass makes today's read): the pass
  -- reads list_phone_due, so the probe asks the same predicate (0186 phone_due_any, list_phone_due
  -- with limit 2) and cannot disagree with it. Asked only when the read above found a row: every row
  -- list_phone_due returns is one of them (its due CTE is the same filters, its hold the same, and
  -- phone_due_row_dialable requires the same started appointment), so "none above" means "none
  -- there" without paying list_phone_due's per-row checks on every probe.
  if v_due and v_dialable and not v_gate then
    v_due := screening_v2.work_probe_phone_dialable(v_now, v_backoff, v_hold);
  end if;

  -- ── expired_attempt_leases: reclaim_phone_attempt_leases (0112), its scan ────────────────────
  -- `lease_expires_at <= v_now` is implied by the grace being >= 0 (both CASE arms are; the grace
  -- function returns 120 s, asserted by the SQL suite); it lets the live-lease index bound the read.
  v_reclaim := exists (
    select 1
      from screening_v2.phone_call_attempts
     where state in ('admitted','ringing','answered_unclassified','human','machine')
       and lease_expires_at is not null
       and lease_expires_at <= v_now
       and lease_expires_at <=
             v_now - case
                       when answered_at is null then interval '0 seconds'
                       when state = 'machine' then interval '0 seconds'
                       else screening_v2.phone_answered_reclaim_grace()
                     end);

  -- ── appointments_overdue: expire_phone_appointments (0114), its scan and its wedge release ───
  -- The control read is the function's own: a missing row is halted; a stamp later than p_now is
  -- ignored (null).
  v_ctl_at := case when v_ctl_updated <= v_now then v_ctl_updated end;
  v_expire := exists (
      select id, engagement_id
        from screening_v2.phone_appointments
       where status in ('scheduled', 'confirmed')
         and ends_at + (v_exp_grace * interval '1 second') <= v_now
         and (exists (select 1 from screening_v2.phone_engagements e
                       where e.id = phone_appointments.engagement_id and e.terminal_at is not null)
              or v_now >= ((screening_v2.phone_ist_date(starts_at)::timestamp
                            + screening_v2.phone_ist_window_close_at())
                           at time zone 'Asia/Kolkata')
              or (not v_halted
                  and greatest(ends_at, v_ctl_at) + (v_exp_grace * interval '1 second') <= v_now)))
    or exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'scheduled'
         and e.terminal_at is null
         and e.updated_at + (v_exp_grace * interval '1 second') <= v_now
         and coalesce(e.next_eligible_at, '-infinity'::timestamptz) <= v_now
         and not exists (select 1 from screening_v2.phone_appointments ap
                          where ap.engagement_id = e.id
                            and ap.status in ('scheduled', 'confirmed')));

  -- ── The full-probe sweeps (see the header): once a minute, null otherwise ────────────────────
  if v_full then
    -- ── sweeps.dayroll: sweep_phone_day_rolled (0045), its scan ──────────────────────────────────
    v_dayroll := exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'awaiting_retry'
         and e.terminal_at is null
         and screening_v2.phone_ist_date(v_now)
             > screening_v2.phone_ist_date(coalesce(e.last_attempt_at, v_now)));

    -- ── sweeps.sameday: sweep_phone_same_day_retry (0095), its scan ──────────────────────────────
    v_sameday := exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'awaiting_retry'
         and e.terminal_at is null
         and e.last_attempt_at is not null
         and screening_v2.phone_ist_date(v_now)
             = screening_v2.phone_ist_date(e.last_attempt_at)
         and v_now >= e.last_attempt_at
                      + screening_v2.phone_same_day_retry_delay()
         and (
           select coalesce(max(a.ist_day_seq), 0)
             from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id
              and a.ist_date = screening_v2.phone_ist_date(v_now)
              and a.kind = any (array['initial','no_answer_retry','scheduled'])
              and (a.state <> 'abandoned'
                   or a.abandon_reason is distinct from 'infra_deferred')
         ) < 2);

    -- ── sweeps.orphansess: sweep_phone_orphan_sessions (0096), its scan (without the row lock) ────
    v_orphan := exists (
      select s.id as session_id
        from screening_v2.call_sessions s
       where s.mode = 'live'
         and s.status = 'waiting'
         and s.started_at is not null
         and s.started_at <= v_now - (v_orphan_grace * interval '1 second')
         and not exists (
           select 1
             from screening_v2.phone_call_attempts a2
             join screening_v2.phone_engagements e2 on e2.id = a2.engagement_id
            where e2.candidate_id = s.candidate_id
              and a2.state in ('admitted','ringing','answered_unclassified','human','machine')
         )
         and not exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.session_id = s.id
         )
         and not exists (
           select 1 from screening_v2.phone_engagements e
            where e.session_id = s.id
              and e.terminal_at is null
         ));

    -- ── sweeps.stranded: sweep_phone_stranded_sessions (0125), its three scans ───────────────────
    -- (a) the stranded scan;
    v_stranded := exists (
        select e.id
          from screening_v2.phone_engagements e
          join screening_v2.call_sessions s on s.id = e.session_id
         where e.terminal_at is null
           and e.state in ('eligible','scheduled','reconnecting')
           and e.session_id is not null
           and s.status in ('completed','failed','cancelled','expired')
           and greatest(coalesce(s.ended_at, s.started_at), e.updated_at)
               <= v_now - (v_strand_grace * interval '1 second')
           and not exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = e.id
                and ap.source = 'candidate_voice'
                and ap.status in ('scheduled','confirmed')
           )
           and not exists (
             select 1 from screening_v2.job_queue q
              where q.name = 'phone.assessment'
                and q.dedup_key = 'phone.assessment:' || e.session_id::text
                and q.status in ('pending','active','delayed')
           ))
      -- (b) the late completion scan (an engagement this sweep aborted whose score landed later);
      or exists (
        select e.id
          from screening_v2.phone_engagements e
         where e.state = 'failed'
           and e.state_reason = 'assessment_aborted'
           and e.session_id is not null
           and exists (
             select 1 from screening_v2.phone_call_events ev
              where ev.source = 'internal'
                and ev.provider_event_id
                    = 'stranded:' || e.session_id::text || ':assessment.aborted'
                and ev.engagement_id = e.id
                and ev.applied)
           and exists (
             select 1 from screening_v2.assessments a
              where a.session_id = e.session_id
                and a.source = 'phone')
           and not exists (
             select 1 from screening_v2.phone_engagements n
              where n.application_link_id = e.application_link_id
                and n.cycle_number > e.cycle_number));
    -- (c) the zero-answer heal scan, under the same system_config gate the sweep reads.
    if not v_stranded then
      begin
        select (c.value ->> 'since')::timestamptz
          into v_heal_since
          from screening_v2.system_config c
         where c.key in ('phone_zero_answer_relabel_heal');
      exception when others then
        v_heal_since := null;
      end;
      if v_heal_since is not null then
        v_stranded := exists (
          select e.id
            from screening_v2.phone_engagements e
           where e.state = 'completed'
             and e.terminal_at is not null
             and e.terminal_at >= greatest(v_heal_since, v_now - interval '7 days')
             and e.session_id is not null
             and exists (
               select 1
                 from (select a.source, a.evidence_grade, a.evidence_answered
                         from screening_v2.assessments a
                        where a.session_id = e.session_id
                        order by a.created_at desc, a.revision desc, a.id desc
                        limit 1) l
                where l.source = 'phone'
                  and l.evidence_grade = 'insufficient'
                  and l.evidence_answered = 0));
      end if;
    end if;

    -- ── sweeps.recstrand: sweep_phone_stranded_recordings (0071), its scan (without the row lock) ─
    v_recstrand := exists (
      select s.id
        from screening_v2.call_sessions s
       where s.status = 'in_progress'
         and s.recording_egress_id is not null
         and s.recording_object_key is null
         and s.recording_egress_status = 'active'
         and s.recording_deleted_at is null
         and s.recording_revoked_at is null
         and coalesce(s.recording_quarantined, false) = false
         -- ▼ 0269 drop rule
         and not screening_v2.phone_drop_recording_waits(s.id, v_now)
         -- ▲ 0269 drop rule
         and greatest(coalesce(s.updated_at, s.started_at), s.started_at)
             <= v_now - (v_rec_grace * interval '1 second'));
  else
    v_dayroll := null;
    v_sameday := null;
    v_orphan := null;
    v_stranded := null;
    v_recstrand := null;
  end if;

  -- ── sweeps.partialfin: finalize_phone_partial_sessions (0125), its scan (without the row lock) ─
  -- One EXISTS per arm of its status test (in_progress; expired/grace_timeout), each with the whole
  -- of the rest of the WHERE, so each arm reads its own partial index. exists(P and (A or B)) is
  -- exists(P and A) or exists(P and B).
  v_partial := exists (
      select s.id as session_id
        from screening_v2.call_sessions s
        join lateral (
          select att.*
            from screening_v2.phone_call_attempts att
           where att.session_id = s.id
           order by att.admitted_at desc
           limit 1
        ) a on true
       where s.mode = 'live'
         and s.started_at is not null
         and not exists (
           select 1 from screening_v2.assessments a2
            where a2.session_id = s.id and a2.source = 'phone'
         )
         and s.status = 'in_progress'
         -- ▼ 0269 drop rule
         and not screening_v2.phone_drop_session_held(s.id, a.id, v_now)
         -- ▲ 0269 drop rule
         and (
           (a.state in ('ended','human','machine')
              and a.ended_at is not null
              and a.ended_at <= v_now - (v_pf_grace * interval '1 second'))
           or
           (a.lease_expires_at is not null
              and a.lease_expires_at <= v_now - (v_pf_grace * interval '1 second')
              and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
           or
           (a.state = 'abandoned'
              and coalesce(a.ended_at, a.lease_expires_at) is not null
              and coalesce(a.ended_at, a.lease_expires_at)
                    <= v_now - (v_pf_grace * interval '1 second'))
         )
         and not (
           coalesce(a.ended_at, a.lease_expires_at) is not null
           and v_now < coalesce(a.ended_at, a.lease_expires_at) + interval '30 minutes'
           and exists (
             select 1 from screening_v2.phone_engagements re
              where re.session_id = s.id
                and (re.state in ('reconnecting','dialing')
                     or exists (
                       select 1 from screening_v2.phone_call_attempts na
                        where na.engagement_id = re.id
                          and na.id <> a.id
                          and na.admitted_at > a.admitted_at
                          and na.ended_at is null
                          and na.state in ('admitted','ringing','answered_unclassified',
                                           'human','machine'))))
         ))
    or exists (
      select s.id as session_id
        from screening_v2.call_sessions s
        join lateral (
          select att.*
            from screening_v2.phone_call_attempts att
           where att.session_id = s.id
           order by att.admitted_at desc
           limit 1
        ) a on true
       where s.mode = 'live'
         and s.started_at is not null
         and not exists (
           select 1 from screening_v2.assessments a2
            where a2.session_id = s.id and a2.source = 'phone'
         )
         and (s.status = 'expired' and s.terminal_reason = 'grace_timeout'
             and screening_v2.phone_attempt_score_suppression(a.id) is null
             and not exists (
               select 1 from screening_v2.phone_engagements we
                where we.id = a.engagement_id
                  and we.state in ('opted_out','wrong_number'))
             and not exists (
               select 1 from screening_v2.phone_call_events ev
                where ev.attempt_id = a.id
                  and ev.event_type = 'candidate.opt_out')
             )
         and (
           (a.state in ('ended','human','machine')
              and a.ended_at is not null
              and a.ended_at <= v_now - (v_pf_grace * interval '1 second'))
           or
           (a.lease_expires_at is not null
              and a.lease_expires_at <= v_now - (v_pf_grace * interval '1 second')
              and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
           or
           (a.state = 'abandoned'
              and coalesce(a.ended_at, a.lease_expires_at) is not null
              and coalesce(a.ended_at, a.lease_expires_at)
                    <= v_now - (v_pf_grace * interval '1 second'))
         )
         and not (
           coalesce(a.ended_at, a.lease_expires_at) is not null
           and v_now < coalesce(a.ended_at, a.lease_expires_at) + interval '30 minutes'
           and exists (
             select 1 from screening_v2.phone_engagements re
              where re.session_id = s.id
                and (re.state in ('reconnecting','dialing')
                     or exists (
                       select 1 from screening_v2.phone_call_attempts na
                        where na.engagement_id = re.id
                          and na.id <> a.id
                          and na.admitted_at > a.admitted_at
                          and na.ended_at is null
                          and na.state in ('admitted','ringing','answered_unclassified',
                                           'human','machine'))))
         ));

  -- ── live_attempts: the phone-reconcile read (livekit-phone/stores.ts listDueAttempts) ────────
  -- Live attempt states (PHONE_LIVE_ATTEMPT_STATES), admitted inside [now - lookback, now - min
  -- age], lease still held, joined to its engagement (the read's !inner embed).
  v_live := exists (
    select 1
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where a.state in ('admitted','ringing','answered_unclassified','human','machine')
       and a.admitted_at <= v_now - make_interval(secs => v_rc_min)
       and a.admitted_at >= v_now - make_interval(secs => v_rc_back)
       and a.lease_expires_at > v_now);

  return jsonb_build_object(
    'control_present', v_ctl_found,
    'halted', v_halted,
    'halt_reason', case when v_ctl_found then v_halt_reason else 'halt_unreadable' end,
    'test_gate', v_gate,
    'due_exists', v_due,
    'expired_attempt_leases', v_reclaim,
    'appointments_overdue', v_expire,
    'sweeps', jsonb_build_object(
      'dayroll', v_dayroll,
      'sameday', v_sameday,
      'orphansess', v_orphan,
      'stranded', v_stranded,
      'recstrand', v_recstrand,
      'partialfin', v_partial),
    'live_attempts', v_live);
end;
$$;

-- reclaim_phone_attempt_leases: 0256, line 2864.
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
  -- ▼ 0269 drop rule
  v_drop_last screening_v2.phone_call_attempts%rowtype;
  v_drop_slot timestamptz;
  v_drop_next timestamptz;
  -- ▲ 0269 drop rule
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

      -- ▼ 0269 drop rule
      -- This call went on with an interview that broke off before, and was lost on our side. Marked, so the answers
      -- stay (or are scored after the third call); a lost quick call is not placed a second time.
      v_drop_last := null;
      select a.* into v_drop_last
        from screening_v2.phone_engagements e
        join screening_v2.call_sessions s on s.id = e.session_id and s.status = 'in_progress'
        join screening_v2.phone_call_attempts a on a.session_id = e.session_id and a.id <> v_att.id
       where e.id = v_att.engagement_id and e.state in ('dialing', 'in_call') and e.terminal_at is null
       order by a.admitted_at desc, a.attempt_seq desc
       limit 1;
      if v_drop_last.drop_rule in ('quick', 'next_day') then
        v_drop_next := screening_v2.phone_next_window_open(
                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
        select min(ap.starts_at) into v_drop_slot from screening_v2.phone_appointments ap
         where ap.engagement_id = v_att.engagement_id and ap.status in ('scheduled', 'confirmed') and ap.starts_at > p_now;
        if v_drop_slot is null and screening_v2.phone_max_dials_per_cycle() > 0
           and screening_v2.phone_cycle_auto_dials(v_att.engagement_id) >= screening_v2.phone_max_dials_per_cycle()
           and not screening_v2.phone_engagement_callback_owed(v_att.engagement_id) then
          v_att.prior_engagement_state := 'eligible';
          v_redial_at := v_drop_next + interval '30 days';
          update screening_v2.phone_call_attempts set drop_rule = 'done'
           where id = case when v_att.session_id = v_drop_last.session_id then v_att.id else v_drop_last.id end;
        else
          if v_att.kind = 'reconnect' then
            v_att.prior_engagement_state := case when v_drop_slot is null then 'eligible' else 'scheduled' end;
            v_redial_at := least(v_drop_next, v_drop_slot);
          end if;
          update screening_v2.phone_call_attempts set drop_rule = 'next_day'
           where id = v_att.id and session_id = v_drop_last.session_id;
        end if;
      end if;
      -- ▲ 0269 drop rule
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
         -- ▼ 0269 drop rule
         -- Kept for the next day's call: the interview is not over.
         and not screening_v2.phone_drop_session_held(s.id, v_att.id, p_now)
         -- ▲ 0269 drop rule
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

-- apply_phone_event: 0256, line 3124.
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
  -- ▼ 0269 drop rule
  v_drop_percent           integer;       -- the switch; null = off
  v_drop_pos               text;          -- where the interview stands
  v_drop_last              screening_v2.phone_call_attempts%rowtype;  -- the last other call of the open session
  v_drop_rule              text;          -- the mark of this call
  v_drop_close             boolean := false;  -- this was the last call: the kept answers are scored
  v_drop_used              boolean := false;  -- the three calls are used
  v_drop_next              timestamptz;
  v_drop_slot              timestamptz;
  v_drop_withdrawn         boolean := false;  -- they withdrew while waiting: every booked slot goes too
  -- ▲ 0269 drop rule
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
    -- ▼ 0269 drop rule
    -- On a later day nobody has heard the notice yet: a hang-up during it is one before consent.
    v_consented_live := v_consented_live and not screening_v2.phone_session_gate_stale(v_eng.session_id, p_now);
    -- ▲ 0269 drop rule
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
      -- ▼ 0269 drop rule
      -- The same lost race when the drop left the person waiting for a later call; and "wrong person" said on a call of
      -- ours, which nobody may call again either.
      when (p_event_type = 'candidate.opt_out'
            or (p_event_type = 'candidate.wrong_number' and v_att.kind <> 'inbound'))
           and p_source = 'internal'
           and v_att.id is not null
           and v_att.engagement_id = v_eng.id
           and v_att.state = 'ended'
           and v_att.outcome_class = 'disconnected'
           and v_att.drop_rule is not null
           and (p_epoch is null or p_epoch = v_eng.epoch)
           and v_eng.state in ('eligible', 'scheduled', 'reconnecting')
           and v_att.id = (select a.id from screening_v2.phone_call_attempts a
                            where a.engagement_id = v_eng.id
                            order by a.admitted_at desc, a.attempt_seq desc
                            limit 1) then
        v_new_state := case when p_event_type = 'candidate.opt_out' then 'opted_out' else 'wrong_number' end;
        v_reason := case when p_event_type = 'candidate.opt_out' then 'candidate_opt_out' else 'wrong_number' end;
        v_drop_withdrawn := true;   -- every booked slot goes with it
      -- ▲ 0269 drop rule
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
  -- ▼ 0269 drop rule
  -- NO CALL STRAIGHT BACK. Decides again what follows on an ended call: after a hang-up in the interview while the
  -- switch is on, and after any call to a person whose answers are being kept. Without either it changes nothing.
  if v_att.id is not null and v_att_state = 'ended' and v_new_state is not null then
    v_drop_percent := screening_v2.phone_drop_quick_percent();
    select a.* into v_drop_last
      from screening_v2.phone_call_attempts a
      join screening_v2.call_sessions s on s.id = a.session_id and s.status = 'in_progress'
     where a.session_id = v_eng.session_id and a.id <> v_att.id
     order by a.admitted_at desc, a.attempt_seq desc
     limit 1;
    v_drop_next := screening_v2.phone_next_window_open(
                     (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
    select min(ap.starts_at) into v_drop_slot
      from screening_v2.phone_appointments ap
     where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.starts_at > p_now;
    -- This call counts by the outcome it gets below; the row does not have it yet.
    v_drop_used := coalesce(screening_v2.phone_max_dials_per_cycle() > 0
      and screening_v2.phone_cycle_auto_dials(v_eng.id, v_att.id, v_outcome) >= screening_v2.phone_max_dials_per_cycle(), false)
      and not screening_v2.phone_engagement_callback_owed(v_eng.id)
      and not (v_att.kind = 'scheduled' and v_outcome is not distinct from 'provider_error');

    if v_drop_percent is not null and v_outcome = 'disconnected'
       and (p_event_type = 'sip.participant_left'
            -- a break on the line's side is taken up again as before, but never by a fourth call
            or (p_event_type = 'sip.connection_aborted' and v_drop_used)) then
      -- An answer that is being written at this moment counts: wait for it.
      perform 1 from screening_v2.call_sessions s where s.id = v_eng.session_id for share;
      v_drop_pos := screening_v2.phone_drop_position(v_eng.session_id, v_drop_percent);
      if v_drop_pos = 'quick'
         and v_new_state = 'reconnecting'            -- inside calling hours
         and v_eng.reconnects_used = 0
         and not v_drop_used
         and (v_drop_slot is null or v_drop_slot > p_now + interval '10 minutes')
         and not exists (select 1 from screening_v2.phone_call_attempts a
                          where a.engagement_id = v_eng.id and a.kind = 'reconnect') then
        v_drop_rule := 'quick';                      -- the reconnect as granted above, once per cycle
      elsif v_drop_pos is not null then
        v_charge := null; v_defer := false; v_reason := null;
        if v_drop_pos = 'done' then
          v_drop_rule := 'done';
        else
          v_drop_rule := 'next_day';
        end if;
      end if;
    elsif v_outcome = 'callback_deferred' and screening_v2.phone_drop_earlier(v_eng.session_id, v_att.id) then
      -- "Call me later" in an interview with kept answers: the session is not given up.
      v_detach_session := false;
      if v_new_state = 'eligible' then
        v_drop_rule := 'next_day';
      end if;
    elsif v_drop_last.drop_rule in ('quick', 'next_day') then
      if (v_new_state = 'abandoned_no_answer'
          and v_reason in ('no_answer_budget_exhausted', 'rejected_twice', 'pre_consent_hangup_limit'))
         or (v_new_state in ('awaiting_retry', 'eligible') and v_drop_used and v_drop_slot is null) then
        -- No further call, and there are answers: they are scored, as after any partial interview.
        v_drop_close := true;
        v_new_state := 'eligible'; v_reason := null; v_defer_at := v_drop_next + interval '30 days';
      elsif v_new_state = 'awaiting_retry' and v_att.kind = 'reconnect' and v_drop_last.drop_rule = 'quick' then
        -- The quick call was not answered: no second one today.
        if v_drop_slot is not null then
          v_new_state := 'scheduled';
        end if;
        v_defer_at := least(v_drop_next, v_drop_slot);
      end if;
    end if;

    if v_drop_rule in ('next_day', 'done') then
      v_new_state := 'eligible';
      v_defer_at  := v_drop_next;
      if v_drop_rule = 'next_day' and v_drop_slot is not null then
        v_new_state := 'scheduled';                  -- a promised time is kept
        v_defer_at  := least(v_drop_next, v_drop_slot);
      elsif v_drop_used and v_eng.session_id is not null then
        v_drop_rule := 'done';
      end if;
      -- No call of ours any more, also when the scoring is late: it ends the screening long before this day.
      if v_drop_rule = 'done' then
        v_defer_at := v_drop_next + interval '30 days';
      end if;
    end if;
  end if;
  -- ▲ 0269 drop rule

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
  -- ▼ 0269 drop rule
  if v_drop_rule is not null then
    update screening_v2.phone_call_attempts set drop_rule = v_drop_rule where id = v_att.id;
  end if;
  if v_drop_close then
    update screening_v2.phone_call_attempts set drop_rule = 'done' where id = v_drop_last.id;
  end if;
  -- No call any more: a booked time goes with it, as when an interview is completed in a call they placed.
  if v_drop_close or v_drop_rule = 'done' then
    update screening_v2.phone_appointments
       set status = 'cancelled', cancel_reason = 'engagement_cancelled', version = version + 1, updated_at = p_now
     where engagement_id = v_eng.id and status in ('scheduled', 'confirmed');
    -- An older "call now" must not bring the next call forward (partner_press_call_now): there is none.
    update screening_v2.phone_engagements set state_reason = null where id = v_eng.id and state_reason = 'call_now';
  end if;
  -- A waiting person has no step to opted_out (from `eligible`) or wrong_number: it goes through dialing, inside this
  -- transaction, as 0199 does.
  if (v_new_state = 'opted_out' and v_eng.state = 'eligible')
     or (v_new_state = 'wrong_number' and v_eng.state in ('eligible', 'scheduled', 'reconnecting')) then
    update screening_v2.phone_engagements set state = 'dialing', updated_at = p_now where id = v_eng.id;
  end if;
  -- ▲ 0269 drop rule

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
  -- ▼ 0269 drop rule
  -- Who withdraws while waiting for the next call has no booked call left either (taken before call_sessions, as above).
  if v_drop_withdrawn then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed');
  end if;
  -- ▲ 0269 drop rule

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

-- confirm_candidate_voice_callback: 0266, line 23.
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
  -- ▼ 0269 drop rule
  v_drop_keep boolean := false;
  -- ▲ 0269 drop rule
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
  -- ▼ 0269 drop rule
  -- The answers of an earlier call are on this session: it stays, and the booked call goes on with it.
  v_drop_keep := screening_v2.phone_drop_earlier(v_eng.session_id, p_attempt_id);
  -- ▲ 0269 drop rule
  update screening_v2.phone_engagements
     set state = 'scheduled', state_reason = 'candidate_callback_confirmed',
         -- ▼ 0269 drop rule
         -- was:          session_id = null,
         session_id = case when v_drop_keep then session_id else null end,
         -- ▲ 0269 drop rule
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
  -- ▼ 0269 drop rule
  if v_drop_keep then
    update screening_v2.phone_call_attempts set drop_rule = 'next_day'
     where id = p_attempt_id and session_id = v_eng.session_id;
    -- nothing to release below, and the audit row says so
    v_bound_session_id := null;
    v_attempt.session_id := null;
  end if;
  -- ▲ 0269 drop rule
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

-- schedule_phone_appointment: 0265, line 26.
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
  -- ▼ 0269 drop rule
  -- The wait after a broken-off call refuses no time they or the team name.
  v_own_time := v_own_time
    or (p_source in ('candidate_whatsapp', 'hr_manual') and screening_v2.phone_drop_wait(v_eng.id, p_now));
  -- ▲ 0269 drop rule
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

-- phone_callback_press: 0257, line 472.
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
    -- ▼ 0269 drop rule
    -- The interview is over and waits only for its score: no call can be promised.
    elsif screening_v2.phone_drop_over(v_eng.id) then
      v_out := 'closed';
    -- ▲ 0269 drop rule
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
        -- ▼ 0269 drop rule
        -- Nor does the wait after a broken-off call.
        v_shape := v_shape or screening_v2.phone_drop_wait(v_eng.id, p_now);
        -- ▲ 0269 drop rule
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

-- stamp_phone_attempt_dial: 0268, line 6211.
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
    -- ▼ 0269 drop rule
    -- was:     when screening_v2.whatsapp_own_round(v_eng_id) then 'wa_tap'
    -- After a hang-up in the interview the calls that follow by themselves are ours, and count in our three. Theirs is the one
    -- they asked for since: "Call me now" (every press leaves its outcome and its time) or "tomorrow" (a deferral and our answer
    -- to it), and only the next call after they asked. The words of our answers alone prove nothing: a plain "ok" gets them too.
    when screening_v2.whatsapp_own_round(v_eng_id)
         and (not exists (select 1 from screening_v2.phone_call_attempts x
                           where x.engagement_id = v_eng_id and x.id <> p_attempt_id and x.drop_rule is not null)
              or exists (
                select 1
                  from screening_v2.phone_engagements g
                  join screening_v2.whatsapp_threads t on t.application_link_id = g.application_link_id and t.lane in ('warm', 'cold')
                 cross join lateral (select max(x.ended_at) as at from screening_v2.phone_call_attempts x
                                      where x.engagement_id = g.id and x.id <> p_attempt_id and x.drop_rule is not null) d
                 cross join lateral (
                       select t.tap_outcome_at as at where t.tap_outcome in ('stamped', 'soon', 'out_of_hours', 'tomorrow')
                       union all
                       select max(m.created_at) from screening_v2.whatsapp_messages m
                        where m.thread_id = t.id and m.purpose = 'reply' and m.reply_code = 'tomorrow' and m.created_at <= v_created
                          and t.deferral_cycle = g.cycle_number and t.deferrals >= 1 and t.deferred_until > d.at) r
                 where g.id = v_eng_id and r.at > d.at and r.at <= v_created
                   and not exists (select 1 from screening_v2.phone_call_attempts x
                                    where x.engagement_id = v_eng_id
                                      and x.id <> p_attempt_id
                                      and x.created_at >= r.at
                                      and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')))) then 'wa_tap'
    -- ▲ 0269 drop rule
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

-- whatsapp_tap_press: 0268, line 2787.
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
    -- ▼ 0269 drop rule
    -- A hang-up is reported up to a minute late: their request is kept, and whatsapp_tap_followups does it once we know.
    if v_peek.state = 'in_call' and screening_v2.phone_drop_quick_percent() is not null then
      update screening_v2.whatsapp_threads set tap_in_call_at = p_now where id = v_thr.id;
    end if;
    -- ▲ 0269 drop rule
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
    -- ▼ 0269 drop rule
    -- The interview is over and waits only for its score: no call can be promised.
    elsif screening_v2.phone_drop_over(v_eng.id) then
      v_out := 'closed';
    -- ▲ 0269 drop rule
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
        -- ▼ 0269 drop rule
        -- Nor does the wait after a broken-off call.
        v_park := v_park or screening_v2.phone_drop_wait(v_eng.id, p_now);
        -- ▲ 0269 drop rule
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

-- whatsapp_tap_followups: 0268, line 3075.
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
  -- ▼ 0269 drop rule
  -- "Call me now" while we still took them to be on the phone. If the hang-up is reported within two minutes, it is done now, as a
  -- press that comes a moment later: our reply first, then the call. Before the loop, and one a run: only this thread is
  -- held while the press waits for the round. A mark ends here whatever becomes of it, so it causes one call at most.
  select t.* into r
    from screening_v2.whatsapp_threads t
    left join lateral (select e.state from screening_v2.phone_engagements e
                        where e.application_link_id = t.application_link_id
                        order by e.cycle_number desc, e.created_at desc, e.id desc
                        limit 1) c on true
   where t.tap_in_call_at is not null
     and (c.state is distinct from 'in_call' or t.tap_in_call_at < p_now - interval '2 minutes')
   order by t.tap_in_call_at, t.id
   limit 1
   for update of t skip locked;
  if found then
    update screening_v2.whatsapp_threads set tap_in_call_at = null where id = r.id;
    -- What came since goes first: a question of ours that is open, a later press, tomorrow, or any message of theirs but a yes. During
    -- a call "tomorrow" and a time are stored nowhere else, so the receipts are asked, of the whole number: the message may be filed
    -- under another application of theirs. `met` can stand for any words. The chat answers that message.
    if screening_v2.whatsapp_tap_open(r.id, p_now)     -- the round goes on, no time is booked; a cold lead has said yes
       and r.pending_confirm is null
       and (r.tap_outcome_at is null or r.tap_outcome_at < r.tap_in_call_at)
       and not exists (select 1 from screening_v2.whatsapp_inbound_receipts x
                        where x.thread_id in (select n.id from screening_v2.whatsapp_threads n where n.recipient_sha256 = r.recipient_sha256)
                          and x.received_at > r.tap_in_call_at
                          and coalesce(x.class, '') not in ('yes', 'filler'))
       and exists (
             select 1 from screening_v2.phone_engagements e
              cross join lateral (select a.drop_rule, a.ended_at from screening_v2.phone_call_attempts a
                                   where a.engagement_id = e.id
                                   order by a.admitted_at desc, a.attempt_seq desc
                                   limit 1) a
              where e.application_link_id = r.application_link_id and e.terminal_at is null
                and not coalesce(r.deferral_cycle = e.cycle_number and r.deferred_until > p_now, false)
                and a.drop_rule = 'next_day'
                and a.ended_at <= r.tap_in_call_at + interval '2 minutes'
                and a.ended_at > p_now - interval '10 minutes') then
      begin
        perform screening_v2.whatsapp_tap_apply(r.id, 'now', 'text', r.tap_in_call_at, false, true, p_now);
      exception when others then
        -- The other follow-ups go on; the team sees the request.
        raise warning 'whatsapp_tap_followups: a kept "call me now" failed (%)', sqlstate;
        update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = r.id;
      end;
    end if;
  end if;
  -- ▲ 0269 drop rule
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

-- whatsapp_book_check: 0246, line 201.
create or replace function screening_v2.whatsapp_book_check(
  p_thread_id uuid, p_slot timestamptz, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_eng   screening_v2.phone_engagements%rowtype;
  v_link  screening_v2.ashby_application_links%rowtype;
  v_cand  screening_v2.candidates%rowtype;
  v_own   screening_v2.phone_appointments%rowtype;
  v_local timestamp;
  v_day   date;
  v_max   integer;
  v_n     integer;
  v_gate  jsonb;
begin
  -- 1. invalid
  if p_thread_id is null or p_slot is null or p_exclude_phone_parsing is null or p_now is null
     or not isfinite(p_now) or not isfinite(p_slot) then
    return 'invalid';
  end if;
  v_local := p_slot at time zone 'Asia/Kolkata';
  if extract(second from v_local) <> 0 or extract(minute from v_local)::integer % 15 <> 0 then
    return 'invalid';
  end if;
  -- 2. closed (the thread)
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if not found or v_thr.lane is null or v_thr.lane not in ('warm', 'cold') or v_thr.opted_out_at is not null
     or v_thr.closed_reason is not null or (v_thr.lane = 'cold' and v_thr.answer = 'no') then
    return 'closed';
  end if;
  -- 3. stop_pending
  if v_thr.pending_confirm = 'stop' then
    return 'stop_pending';
  end if;
  -- 4-7. the time itself
  if p_slot <= p_now then
    return 'past';
  end if;
  if p_slot < p_now + interval '15 minutes' then
    return 'too_soon';
  end if;
  v_day := screening_v2.phone_ist_date(p_slot);
  if v_day > screening_v2.phone_ist_date(p_now) + 3 then
    return 'too_far';
  end if;
  if v_local::time < time '09:00' or v_local::time > time '20:45' then
    return 'out_of_hours';
  end if;
  -- 8. closed (the cycle; whatsapp_tap_press's predicates)
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_eng.id is null or v_eng.terminal_at is not null then
    return 'closed';
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if v_link.id is null or v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
    return 'closed';
  end if;
  select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
  if v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256 then
    return 'closed';
  end if;
  if exists (select 1 from screening_v2.phone_suppressions s1
              where s1.phone_sha256 = screening_v2.sha256_hex(v_cand.phone_e164))
     or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id) then
    return 'closed';
  end if;
  if not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    return 'closed';
  end if;
  v_max := screening_v2.phone_max_dials_per_cycle();
  if (v_max > 0 and v_eng.session_id is null
      and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
      and not screening_v2.phone_engagement_callback_owed(v_eng.id))
     or v_eng.no_answer_attempts >= v_eng.no_answer_limit then
    return 'closed';
  end if;
  if screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) = 'stage_conflict' then
    return 'closed';
  end if;
  if coalesce(p_exclude_phone_parsing, false) and v_link.intake_type = 'phone_parsing' then
    return 'closed';
  end if;
  -- 9. in_call (the cycle, or Guard A: a live call on another cycle of the person or on the line)
  if v_eng.state in ('dialing', 'in_call', 'reconnecting')
     or exists (select 1 from screening_v2.phone_engagements e2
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
    return 'in_call';
  end if;
  -- 10. taken (a slot booked on a call or by staff)
  if exists (select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
                and ap.source <> 'candidate_whatsapp') then
    return 'taken';
  end if;
  -- 11. have
  select ap.* into v_own from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed') and ap.source = 'candidate_whatsapp'
   limit 1;
  if v_own.id is not null and v_own.starts_at = p_slot then
    return 'have';
  end if;
  -- 12. none (M3: nothing that would be refused at the dial is promised)
  if not (v_eng.state in ('eligible', 'awaiting_retry') or (v_eng.state = 'scheduled' and v_own.id is not null)) then
    return 'none';
  end if;
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link.job_mapping_id and m.status = 'enabled') then
    return 'none';
  end if;
  if screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) <> 'ok' then
    return 'none';
  end if;
  if (v_link.intake_type is distinct from 'phone_parsing'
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
    return 'none';
  end if;
  v_gate := screening_v2.phone_due_gate(p_now);
  if coalesce((v_gate -> 'admission' ->> 'halted')::boolean, true) or jsonb_typeof(v_gate -> 'test_gate') = 'object' then
    return 'none';
  end if;
  -- 13. full_day: (a) the cycle's own day count (0114 C5-b predicate) ...
  select coalesce(max(a.ist_day_seq), 0) into v_n
    from screening_v2.phone_call_attempts a
   where a.engagement_id = v_eng.id
     and a.ist_date = v_day
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  if v_n >= 2 then
    return 'full_day';
  end if;
  -- ... (b) M6: the person and the line, across jobs: their counted dials that day plus their live bookings
  -- on other cycles that day.
  select count(*) into v_n
    from screening_v2.phone_call_attempts a
   where a.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                              where e2.candidate_id = v_eng.candidate_id
                             union
                             select e2.id from screening_v2.candidates c2
                               join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                              where c2.phone_e164 = v_cand.phone_e164)
     and a.ist_date = v_day
     and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  select v_n + count(*) into v_n
    from screening_v2.phone_appointments ap
   where ap.engagement_id in (select e2.id from screening_v2.phone_engagements e2
                               where e2.candidate_id = v_eng.candidate_id
                              union
                              select e2.id from screening_v2.candidates c2
                                join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                               where c2.phone_e164 = v_cand.phone_e164)
     and ap.engagement_id <> v_eng.id
     and ap.status in ('scheduled', 'confirmed')
     and ap.ist_date = v_day;
  if v_n >= 2 then
    return 'full_day';
  end if;
  -- ▼ 0269 drop rule
  -- The wait after a broken-off call refuses no time they name (the variable only).
  if screening_v2.phone_drop_wait(v_eng.id, p_now) then
    v_eng.next_eligible_at := null;
  end if;
  -- The interview is over and waits only for its score: no call can be promised.
  if screening_v2.phone_drop_over(v_eng.id) then
    return 'closed';
  end if;
  -- ▲ 0269 drop rule
  -- 14. not_yet
  if v_eng.next_eligible_at is not null and p_slot < v_eng.next_eligible_at then
    return 'not_yet';
  end if;
  -- 15. full (R-4)
  select count(*) into v_n
    from screening_v2.phone_appointments ap
   where ap.status in ('scheduled', 'confirmed')
     and ap.starts_at >= p_slot and ap.starts_at < p_slot + interval '15 minutes'
     and not (ap.engagement_id = v_eng.id and ap.source = 'candidate_whatsapp');
  if v_n >= screening_v2.whatsapp_book_slot_capacity() then
    return 'full';
  end if;
  return 'ok';
end;
$$;

-- whatsapp_natural_ack_code: 0268, line 3952.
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
  -- ▼ 0269 drop rule
  -- The wait after a broken-off call ends when they ask (the variable only).
  if screening_v2.phone_drop_wait(v_eng.id, p_now) then
    v_eng.next_eligible_at := null;
  end if;
  -- ▲ 0269 drop rule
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

-- commit_phone_question_boundary: 0086, line 109.
create or replace function screening_v2.commit_phone_question_boundary(
  p_session_id      uuid,
  p_question_key    text,
  p_expected_index  integer,
  p_source_event_id text,
  p_turns           jsonb,
  p_disposition     text default null,
  p_now             timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_sess       screening_v2.call_sessions%rowtype;
  v_plan       screening_v2.phone_session_plans%rowtype;
  v_prog       screening_v2.phone_session_progress%rowtype;
  v_item       jsonb;
  v_speaker    text;
  v_text       text;
  v_count      integer;
  v_cursor     integer;
  v_expected   text;
  v_base       integer;
  v_updated    integer;
  v_per_item   boolean;
begin
  if p_session_id is null then
    return jsonb_build_object('status', 'unknown_session');
  end if;

  select * into v_sess from screening_v2.call_sessions
   where id = p_session_id for update;
  if not found then
    return jsonb_build_object('status', 'unknown_session');
  end if;

  select * into v_plan from screening_v2.phone_session_plans
   where session_id = p_session_id;
  if not found then
    return jsonb_build_object('status', 'plan_missing');
  end if;

  if p_source_event_id is null
     or p_source_event_id !~ '^[A-Za-z0-9_.:-]{1,200}$'
     or p_question_key is null
     or p_turns is null
     or jsonb_typeof(p_turns) <> 'array' then
    return jsonb_build_object('status', 'invalid_turns');
  end if;
  -- 0086: a non-null disposition must be a member of the closed
  -- vocabulary. Refused BEFORE any write — the API schema gates the same
  -- enum a round-trip earlier, but the database is the boundary of
  -- record and defends its own column.
  if p_disposition is not null and p_disposition not in (
       'asked_answered', 'volunteered_with_evidence', 'asked_declined',
       'asked_unanswered', 'not_delivered', 'skipped_bounded') then
    return jsonb_build_object('status', 'invalid_disposition');
  end if;
  v_count := jsonb_array_length(p_turns);
  if v_count < 2 or v_count > 12 then
    return jsonb_build_object('status', 'invalid_turns');
  end if;

  for v_item in select value from jsonb_array_elements(p_turns) loop
    if jsonb_typeof(v_item) <> 'object' then
      return jsonb_build_object('status', 'invalid_turns');
    end if;
    v_speaker := v_item ->> 'speaker';
    v_text    := btrim(coalesce(v_item ->> 'text', ''));
    if v_speaker is null
       or v_speaker not in ('bot','candidate')
       or v_text = ''
       or length(v_text) > 8000 then
      return jsonb_build_object('status', 'invalid_turns');
    end if;
    if v_item ? 'turn_started_at_ms'
       and v_item ->> 'turn_started_at_ms' is not null
       and (jsonb_typeof(v_item -> 'turn_started_at_ms') <> 'number'
            or v_item ->> 'turn_started_at_ms' !~ '^[1-9][0-9]{0,15}$'
            or (v_item ->> 'turn_started_at_ms')::numeric >= 4102444800000) then
      return jsonb_build_object('status', 'invalid_turns');
    end if;
  end loop;

  if (p_turns -> 0 ->> 'speaker') <> 'bot'
     or (p_turns -> (v_count - 1) ->> 'speaker') <> 'candidate' then
    return jsonb_build_object('status', 'invalid_turns');
  end if;

  select * into v_prog from screening_v2.phone_session_progress
   where session_id = p_session_id and source_event_id = p_source_event_id;
  if found then
    return jsonb_build_object(
      'status', 'applied',
      'applied', true,
      'duplicate', true,
      'question_key', v_prog.question_key,
      'question_index', v_prog.question_index,
      'first_turn_index', v_prog.first_turn_index,
      'last_turn_index', v_prog.last_turn_index,
      'cursor', greatest(coalesce(v_sess.current_question_index, 0), 0),
      'question_count', v_plan.question_count,
      'plan_complete',
        greatest(coalesce(v_sess.current_question_index, 0), 0) >= v_plan.question_count);
  end if;

  if v_sess.status <> 'in_progress' then
    return jsonb_build_object('status', 'session_not_active',
                              'session_status', v_sess.status);
  end if;

  v_cursor := greatest(coalesce(v_sess.current_question_index, 0), 0);
  if p_expected_index is null or p_expected_index <> v_cursor then
    return jsonb_build_object('status', 'stale_cursor',
                              'cursor', v_cursor,
                              'question_count', v_plan.question_count);
  end if;
  if v_cursor >= v_plan.question_count then
    return jsonb_build_object('status', 'plan_complete',
                              'cursor', v_cursor,
                              'question_count', v_plan.question_count);
  end if;
  v_expected := v_plan.questions -> v_cursor ->> 'key';
  if p_question_key <> v_expected then
    return jsonb_build_object('status', 'key_not_current',
                              'cursor', v_cursor,
                              'expected_key', v_expected,
                              'question_count', v_plan.question_count);
  end if;

  select coalesce(max(turn_index), -1) + 1 into v_base
    from screening_v2.transcript_turns where session_id = p_session_id;

  -- ── THE AUTHORSHIP GUARD (0071 / X4b, unchanged) ───────────────────
  select exists (
    select 1 from screening_v2.transcript_turns
     where session_id = p_session_id
       and source_item_id is not null
       and coalesce(is_gate, false) = false
  ) into v_per_item;

  if not v_per_item then
    insert into screening_v2.transcript_turns
      (session_id, turn_index, speaker, text, created_at, turn_started_at_ms)
    select p_session_id,
           v_base + (t.ord - 1)::integer,
           t.value ->> 'speaker',
           btrim(t.value ->> 'text'),
           p_now,
           case when t.value ->> 'turn_started_at_ms' is null then null
                else (t.value ->> 'turn_started_at_ms')::bigint end
      from jsonb_array_elements(p_turns) with ordinality as t(value, ord);
  end if;

  -- Progress and cursor advance ALWAYS run — they are the boundary's real
  -- job. 0086: the row now carries the worker-computed disposition (NULL
  -- from a caller that measures none).
  insert into screening_v2.phone_session_progress
    (session_id, question_key, question_index, source_event_id,
     first_turn_index, last_turn_index, turn_count, committed_at, disposition)
  values
    (p_session_id, p_question_key, v_cursor, p_source_event_id,
     v_base, v_base + v_count - 1, v_count, p_now, p_disposition);

  update screening_v2.call_sessions
     set current_question_index = v_cursor + 1
   where id = p_session_id
     and coalesce(current_question_index, 0) = v_cursor;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'phone question cursor CAS lost under row lock'
      using errcode = 'P0001';
  end if;
  -- ▼ 0269 drop rule
  -- The last answer may be written after the hang-up.
  perform screening_v2.phone_drop_nothing_left(p_session_id, p_now);
  -- ▲ 0269 drop rule

  return jsonb_build_object(
    'status', 'applied',
    'applied', true,
    'duplicate', false,
    'question_key', p_question_key,
    'question_index', v_cursor,
    'first_turn_index', v_base,
    'last_turn_index', v_base + v_count - 1,
    'cursor', v_cursor + 1,
    'question_count', v_plan.question_count,
    'plan_complete', (v_cursor + 1) >= v_plan.question_count);
end;
$$;

-- commit_phone_question_boundary_with_coverage: 0086, line 325.
create or replace function screening_v2.commit_phone_question_boundary_with_coverage(
  p_session_id             uuid,
  p_question_key           text,
  p_expected_index         integer,
  p_source_event_id        text,
  p_turns                  jsonb,
  p_covered_question_keys  text[] default '{}'::text[],
  p_disposition            text default null,
  p_now                    timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_sess screening_v2.call_sessions%rowtype;
  v_plan screening_v2.phone_session_plans%rowtype;
  v_key text;
  v_idx integer;
  v_cursor integer;
  v_first integer;
  v_last integer;
  v_count integer;
  v_result jsonb;
  v_source text;
begin
  select * into v_sess from screening_v2.call_sessions
   where id = p_session_id for update;
  if not found then return jsonb_build_object('status', 'unknown_session'); end if;
  select * into v_plan from screening_v2.phone_session_plans
   where session_id = p_session_id;
  if not found then return jsonb_build_object('status', 'plan_missing'); end if;

  v_cursor := greatest(coalesce(v_sess.current_question_index, 0), 0);
  if p_expected_index is null or p_expected_index <> v_cursor then
    return jsonb_build_object('status', 'stale_cursor', 'cursor', v_cursor,
      'question_count', v_plan.question_count);
  end if;
  if p_covered_question_keys is null or cardinality(p_covered_question_keys) > 3 then
    return jsonb_build_object('status', 'invalid_coverage');
  end if;

  -- Validate that every volunteered key is the next contiguous plan key. This
  -- happens before the base commit so the operation cannot partially apply.
  if cardinality(p_covered_question_keys) > 0 then
    for v_idx in 1..cardinality(p_covered_question_keys) loop
      v_key := p_covered_question_keys[v_idx];
      if v_key is null or v_key !~ '^[A-Za-z0-9_.:-]{1,100}$' then
        return jsonb_build_object('status', 'invalid_coverage');
      end if;
      if v_key <> ((v_plan.questions -> (v_cursor + v_idx)) ->> 'key') then
        return jsonb_build_object('status', 'invalid_coverage', 'cursor', v_cursor);
      end if;
    end loop;
  end if;

  v_result := screening_v2.commit_phone_question_boundary(
    p_session_id, p_question_key, p_expected_index, p_source_event_id,
    p_turns, p_disposition, p_now
  );
  if coalesce(v_result ->> 'status', 'unknown_session') <> 'applied'
     or coalesce((v_result ->> 'duplicate')::boolean, false) then
    return v_result;
  end if;

  v_first := coalesce((v_result ->> 'first_turn_index')::integer, 0);
  v_last := coalesce((v_result ->> 'last_turn_index')::integer, v_first);
  v_count := v_last - v_first + 1;
  for v_idx in 1..coalesce(cardinality(p_covered_question_keys), 0) loop
    v_key := p_covered_question_keys[v_idx];
    v_source := left(p_source_event_id || ':coverage:' || md5(v_key), 200);
    insert into screening_v2.phone_session_progress
      (session_id, question_key, question_index, source_event_id,
       first_turn_index, last_turn_index, turn_count, committed_at, disposition)
    values
      (p_session_id, v_key, v_cursor + v_idx, v_source,
       v_first, v_last, v_count, p_now, 'volunteered_with_evidence');
  end loop;

  if cardinality(p_covered_question_keys) > 0 then
    -- The base RPC already advanced to v_cursor + 1. Persist the same cursor
    -- returned to the worker, including the current objective and all coverage.
    update screening_v2.call_sessions
       set current_question_index = v_cursor + 1 + cardinality(p_covered_question_keys)
     where id = p_session_id;
  end if;
  -- ▼ 0269 drop rule
  -- The last answer may be written after the hang-up.
  perform screening_v2.phone_drop_nothing_left(p_session_id, p_now);
  -- ▲ 0269 drop rule
  return jsonb_set(
    jsonb_set(v_result, '{cursor}', to_jsonb(v_cursor + 1 + coalesce(cardinality(p_covered_question_keys), 0))),
    '{plan_complete}', to_jsonb(v_cursor + 1 + coalesce(cardinality(p_covered_question_keys), 0) >= v_plan.question_count)
  );
exception when unique_violation then
  return jsonb_build_object('status', 'duplicate', 'duplicate', true,
    'applied', true, 'cursor', greatest(coalesce(v_sess.current_question_index, 0), 0));
end;
$$;

-- whatsapp_now_fits: 0268, line 186.
create or replace function screening_v2.whatsapp_now_fits(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.whatsapp_day_left(p_engagement_id, p_now) and coalesce((
    select not (e.state = 'eligible' and e.next_eligible_at > p_now
                -- ▼ 0269 drop rule
                -- the wait after a broken-off call ends when they ask
                and not screening_v2.phone_drop_wait(e.id, p_now)
                -- ▲ 0269 drop rule
                and screening_v2.phone_ist_date(e.next_eligible_at) > screening_v2.phone_ist_date(p_now))
      from screening_v2.phone_engagements e where e.id = p_engagement_id), true);
$$;

revoke all on function screening_v2.phone_drop_quick_percent() from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_quick_percent() to service_role;
revoke all on function screening_v2.phone_drop_position(uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_position(uuid, integer) to service_role;
revoke all on function screening_v2.phone_cycle_auto_dials(uuid, uuid, text) from public, anon, authenticated;
grant execute on function screening_v2.phone_cycle_auto_dials(uuid, uuid, text) to service_role;
revoke all on function screening_v2.phone_drop_earlier(uuid, uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_earlier(uuid, uuid) to service_role;
revoke all on function screening_v2.phone_drop_session_held(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_session_held(uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_drop_recording_waits(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_recording_waits(uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_session_gate_stale(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_session_gate_stale(uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_drop_nothing_left(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_nothing_left(uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_drop_wait(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_wait(uuid, timestamptz) to service_role;
revoke all on function screening_v2.phone_drop_over(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_drop_over(uuid) to service_role;
revoke all on function screening_v2.phone_attempt_score_suppression(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_attempt_score_suppression(uuid) to service_role;
revoke all on function screening_v2.phone_session_callback_leg(uuid) from public, anon, authenticated;
grant execute on function screening_v2.phone_session_callback_leg(uuid) to service_role;
revoke all on function screening_v2.get_phone_assessment_state(uuid) from public, anon, authenticated;
grant execute on function screening_v2.get_phone_assessment_state(uuid) to service_role;
revoke all on function screening_v2.finalize_phone_partial_sessions(integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.finalize_phone_partial_sessions(integer, integer, timestamptz) to service_role;
revoke all on function screening_v2.sweep_phone_stranded_recordings(integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.sweep_phone_stranded_recordings(integer, integer, timestamptz) to service_role;
revoke all on function screening_v2.work_probe_phone(timestamptz, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.work_probe_phone(timestamptz, jsonb) to service_role;
revoke all on function screening_v2.reclaim_phone_attempt_leases(integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.reclaim_phone_attempt_leases(integer, timestamptz) to service_role;
revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz) to service_role;
revoke all on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.confirm_candidate_voice_callback(uuid, timestamptz, timestamptz) to service_role;
revoke all on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.schedule_phone_appointment(uuid, timestamptz, timestamptz, text, uuid, integer, timestamptz) to service_role;
revoke all on function screening_v2.phone_callback_press(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_press(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_press(uuid, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_tap_followups(timestamptz, integer) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_tap_followups(timestamptz, integer) to service_role;
revoke all on function screening_v2.whatsapp_book_check(uuid, timestamptz, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_book_check(uuid, timestamptz, boolean, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_natural_ack_code(uuid, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_natural_ack_code(uuid, boolean, timestamptz) to service_role;
revoke all on function screening_v2.commit_phone_question_boundary(uuid, text, integer, text, jsonb, text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.commit_phone_question_boundary(uuid, text, integer, text, jsonb, text, timestamptz) to service_role;
revoke all on function screening_v2.commit_phone_question_boundary_with_coverage(uuid, text, integer, text, jsonb, text[], text, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.commit_phone_question_boundary_with_coverage(uuid, text, integer, text, jsonb, text[], text, timestamptz) to service_role;
revoke all on function screening_v2.whatsapp_now_fits(uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_now_fits(uuid, timestamptz) to service_role;

notify pgrst, 'reload schema';
