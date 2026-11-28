set local lock_timeout = '10s';

-- R1 staged role-play capacity (M037 S08). The staged role-play runs 25 minutes and the interview
-- about 35 (owner 2026-11-28: "25 min role play or more is fine."), so a staged session needs a
-- longer usage-ledger bound and a larger admission hold:
--
--   legacy (today)  ledger bound 2190 s (residency 2160 + 30)  admission hold 65 participant-minutes
--   staged          ledger bound 2490 s (residency 2460 + 30)  admission hold 85 participant-minutes
--                   (two participants x 2490 s = 83 minutes, rounded up with headroom)
--
-- SHIPS DARK: nothing here changes a number while r1_settings.admission_hold_minutes is 65, and it
-- stays 65 until the final, paused activation calls r1_set_admission_hold(65, 85). Until then every
-- answer, charge, refund, hold and estimate is exactly 0128 / 0131 / 0143's.
--
--   §1. Schema widenings (backward compatible; same constraint names):
--         chk_r1_usage_event_bounds               candidate/agent/manual_test rows <= 2490 s (was 2190)
--         chk_interview_round_held_minutes        held_minutes in (0, 65, 85) (was 0 or 65)
--         chk_r1_settings_admission_hold_minutes  admission_hold_minutes in (65, 85) (was 65); the
--                                                 column default stays 65 and the row is not touched
--   §2. Two internal helpers. r1_current_hold_minutes(): the selected settings hold (65 when the
--       row is missing). r1_usage_max_seconds(): 2490 at hold 85, otherwise 2190, so a legacy
--       deployment keeps refusing a 2191 s row exactly as 0128 does.
--   §3. Every capacity writer and reader re-declared from its LATEST definition, verbatim except
--       the 65 literal, which becomes the selected hold (pinned by r1-migration-0147.test.ts):
--         r1_record_usage              (0128)  bound 2190 -> r1_usage_max_seconds()
--         v_webrtc_minutes_estimate    (0128)  live-unmetered floor greatest(65, ..) -> the hold
--         r1_capacity_snapshot         (0128)  c_hold 65 -> v_settings.admission_hold_minutes
--         r1_refund_uncounted_charge   (0128)  refund 65 -> the hold
--         r1_send_round                (0128)  the Send hold and its capacity check
--         r1_admit_attempt             (0131)  the charge, its floor and capacity check; 0131's
--                                              concurrency limit and lock order are unchanged
--         r1_transition_round          (0128)  the reissue re-check of a lapsed hold
--         r1_meet_public_refusal       (0143)  the public booking capacity check
--         r1_meet_public_capacity      (0143)  the public slot picker's `admits`
--       r1_release_round_hold, r1_sweep_expired_rounds and r1_settle_attempt carry no hold literal
--       (they release held_minutes and call the refund) and are not re-declared.
--   §4. r1_set_admission_hold(expected, target, now): the one reversible activation (65 -> 85) and
--       rollback (85 -> 65). One transaction, in the lock order of every capacity writer (settings,
--       then the hold months, then the rounds): it requires paused admission, no live R1 session,
--       no attempt ended in the last 15 minutes and still unsettled (the worker may yet count it),
--       and no Meet booking with a bot joining or in a call; it re-prices every outstanding Send
--       hold (minutes_reserved) and every uncounted charge kept for a link (minutes_used) by the
--       actual difference in the month that booked it (the 0128 precedent), leaves counted charges,
--       the monthly allocation, ACLs and history untouched, changes the hold, and reports whether
--       one more Send still fits. Asking again for the hold already in force is a no-op answer
--       (`changed: false`), never a second +/-20. Owner/operator only: no API role may call it.
--       The consent notice selection is S09's (its own migration), not this function's.
--   §5. A guard trigger: the hold changes only through r1_set_admission_hold, never by a direct
--       UPDATE (which the widened CHECK would otherwise let through without re-pricing).
--
-- Additive: nothing is re-priced by the migration itself, so like 0131 it may run while an R1
-- session is live. Re-runnable: every constraint is dropped by name before it is re-added.
-- Forward-only. CREATE OR REPLACE keeps the ACLs; they are restated at the end.

-- §1. Schema widenings.
alter table screening_v2.r1_usage_ledger drop constraint if exists chk_r1_usage_event_bounds;
alter table screening_v2.r1_usage_ledger
  add constraint chk_r1_usage_event_bounds check (
    (participant_kind = 'preflight' and seconds <= 15) or
    (participant_kind in ('candidate','agent','manual_test') and seconds <= 2490)
  );
alter table screening_v2.interview_rounds drop constraint if exists chk_interview_round_held_minutes;
alter table screening_v2.interview_rounds
  add constraint chk_interview_round_held_minutes check (held_minutes in (0, 65, 85));
alter table screening_v2.r1_settings drop constraint if exists chk_r1_settings_admission_hold_minutes;
alter table screening_v2.r1_settings
  add constraint chk_r1_settings_admission_hold_minutes check (admission_hold_minutes in (65, 85));

-- §2. Helpers.
create or replace function screening_v2.r1_current_hold_minutes()
returns integer
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select s.admission_hold_minutes from screening_v2.r1_settings s where s.singleton), 65);
$$;

create or replace function screening_v2.r1_usage_max_seconds()
returns integer
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select case when screening_v2.r1_current_hold_minutes() = 85 then 2490 else 2190 end;
$$;

-- §3. The capacity writers and readers, each its latest definition with the hold literal replaced.
-- 0128 r1_record_usage.
create or replace function screening_v2.r1_record_usage(p_session_id uuid,p_round_id uuid,p_participant_kind text,p_event text,p_seconds numeric,p_event_key text,p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare v_session record;
begin
 if p_event_key is null or p_event_key !~ '^[A-Za-z0-9:_-]{1,128}$' or p_seconds < 0 or (p_participant_kind='preflight' and p_seconds>15) or (p_participant_kind <> 'preflight' and p_seconds>screening_v2.r1_usage_max_seconds()) then return jsonb_build_object('status','invalid_usage'); end if;
 select id,interview_round_id,status,mode,updated_at into v_session from screening_v2.call_sessions where id=p_session_id;
 if not found or v_session.interview_round_id is distinct from p_round_id or v_session.mode <> 'browser' or v_session.status not in ('waiting','in_progress') then return jsonb_build_object('status','session_invalid'); end if;
 insert into screening_v2.r1_usage_ledger(session_id,round_id,participant_kind,event,seconds,event_key,occurred_at) values(p_session_id,p_round_id,p_participant_kind,p_event,p_seconds,p_event_key,p_now) on conflict(session_id,event_key) do nothing;
 if not found then return jsonb_build_object('status','ok','duplicate',true); end if;
 return jsonb_build_object('status','ok','duplicate',false);
end; $$;

-- 0128 v_webrtc_minutes_estimate.
create or replace view screening_v2.v_webrtc_minutes_estimate
with (security_invoker = true) as
with ledger as (
  select date_trunc('month', occurred_at)::date as month_start, sum(seconds) / 60.0 as minutes,
         coalesce(sum(seconds) filter (where participant_kind in ('preflight', 'manual_test')), 0) / 60.0 as test_minutes
  from screening_v2.r1_usage_ledger group by 1
), r1_unmetered as (
  select date_trunc('month', coalesce(s.ended_at, s.updated_at, s.started_at, s.created_at))::date as month_start,
    greatest(0, extract(epoch from (coalesce(s.ended_at, s.updated_at, now()) - coalesce(s.started_at, s.created_at)))) * 2 / 60.0 as minutes,
    s.status in ('created', 'waiting', 'in_progress') as live
  from screening_v2.call_sessions s
  where s.interview_round_id is not null
    and not exists (select 1 from screening_v2.r1_usage_ledger l
                     where l.session_id = s.id and l.seconds > 0 and l.participant_kind in ('candidate', 'agent'))
), r1_session_fallback as (
  select month_start, sum(case when live then greatest(screening_v2.r1_current_hold_minutes(), minutes) else minutes end) as minutes,
         sum(case when live then greatest(screening_v2.r1_current_hold_minutes(), minutes) else 0 end) as live_minutes
  from r1_unmetered group by 1
), legacy_browser as (
  select date_trunc('month', coalesce(ended_at, started_at, updated_at))::date as month_start,
    sum((greatest(0, extract(epoch from (coalesce(ended_at, updated_at) - coalesce(started_at, updated_at)))) * 2 + 60) / 60.0) as minutes
  from screening_v2.call_sessions where mode = 'browser' and interview_round_id is null group by 1
), phone as (
  select date_trunc('month', coalesce(a.ended_at, a.created_at))::date as month_start,
    sum((greatest(0, extract(epoch from (coalesce(a.ended_at, a.created_at) - a.created_at))) + 60) / 60.0) as minutes
  from screening_v2.phone_call_attempts a group by 1
), months as (select month_start from ledger union select month_start from r1_session_fallback union select month_start from legacy_browser union select month_start from phone)
select m.month_start, coalesce(l.minutes,0) + coalesce(f.minutes,0) as r1_minutes, coalesce(p.minutes,0) as phone_minutes,
       coalesce(b.minutes,0) as legacy_browser_minutes,
       -- Same rule as the snapshot's pool_estimate: estimates carry the 1.15 margin, the live floors (booked charges) do not.
       (coalesce(l.minutes,0)+coalesce(f.minutes,0)+coalesce(p.minutes,0)+coalesce(b.minutes,0)-coalesce(f.live_minutes,0))*1.15 + coalesce(f.live_minutes,0) as estimated_minutes,
       coalesce(l.test_minutes,0) as r1_test_minutes,
       coalesce(f.live_minutes,0) as r1_live_unmetered_minutes
from months m left join ledger l using(month_start) left join r1_session_fallback f using(month_start)
left join phone p using(month_start) left join legacy_browser b using(month_start);

-- 0128 r1_capacity_snapshot.
create or replace function screening_v2.r1_capacity_snapshot(
  p_now timestamptz default now(),
  p_extra_hold numeric default 0,
  p_extra_used numeric default 0,
  p_extra_actual numeric default 0
) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_mult constant numeric := 1.15;
  c_hold numeric;
  v_month date := date_trunc('month', p_now)::date;
  v_month_start timestamptz := date_trunc('month', p_now);
  v_settings screening_v2.r1_settings%rowtype;
  v_d_hold numeric := coalesce(p_extra_hold, 0);
  v_d_used numeric := greatest(coalesce(p_extra_used, 0), 0);
  v_d_actual numeric := greatest(coalesce(p_extra_actual, 0), 0);
  v_ledger numeric; v_r1_all numeric; v_r1_test numeric; v_live_floor numeric; v_phone numeric; v_legacy numeric;
  v_live_unmetered integer; v_stored_holds numeric; v_ghost_month integer; v_ghost_live integer;
  v_restored numeric; v_outstanding numeric; v_booked numeric; v_used numeric;
  v_actual numeric; v_pool_pure numeric; v_pool_settled numeric; v_baseline numeric;
  v_floor numeric; v_r1_est numeric; v_pool_est numeric;
  v_pool_guard numeric; v_dashboard_applies boolean;
  v_used_post numeric; v_holds_post numeric; v_r1_committed numeric; v_pool_committed numeric;
  v_cloud boolean; v_r1_ok boolean; v_pool_ok boolean;
begin
  select * into v_settings from screening_v2.r1_settings where singleton;
  -- Fail closed: callers read the verdict, and a missing row must not admit.
  if not found then raise exception 'r1_settings row is missing'; end if;
  c_hold := v_settings.admission_hold_minutes;

  select coalesce(max(e.r1_minutes), 0), coalesce(max(e.r1_test_minutes), 0), coalesce(max(e.r1_live_unmetered_minutes), 0),
         coalesce(max(e.phone_minutes), 0), coalesce(max(e.legacy_browser_minutes), 0)
    into v_r1_all, v_r1_test, v_live_floor, v_phone, v_legacy
    from screening_v2.v_webrtc_minutes_estimate e where e.month_start = v_month;
  select coalesce(sum(l.seconds) / 60.0, 0) into v_ledger
    from screening_v2.r1_usage_ledger l
   where l.occurred_at >= v_month_start and l.occurred_at < v_month_start + interval '1 month';
  select count(*) into v_live_unmetered
    from screening_v2.call_sessions s
   where s.interview_round_id is not null and s.status in ('created', 'waiting', 'in_progress')
     and not exists (select 1 from screening_v2.r1_usage_ledger l
                      where l.session_id = s.id and l.seconds > 0 and l.participant_kind in ('candidate', 'agent'));

  select coalesce(sum(r.held_minutes), 0) into v_stored_holds
    from screening_v2.interview_rounds r
   where r.held_minutes > 0 and r.status in ('invited', 'in_progress') and r.expires_at > p_now;
  select count(*) filter (where g.hold_month = v_month),
         count(*) filter (where g.status in ('invited', 'in_progress') and g.expires_at > p_now and g.starts_used < 3)
    into v_ghost_month, v_ghost_live
    from (select r.hold_month, r.status, r.expires_at, r.starts_used
            from screening_v2.interview_rounds r
           where r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted
             and not exists (select 1 from screening_v2.call_sessions s
                              where s.interview_round_id = r.id and s.status in ('created', 'waiting', 'in_progress'))) g;
  v_restored := v_ghost_live * c_hold;
  v_outstanding := v_stored_holds + v_restored;
  select coalesce(max(b.minutes_used), 0) into v_booked
    from screening_v2.r1_budget_month b where b.month_start = v_month;
  v_used := greatest(0, v_booked - v_ghost_month * c_hold);

  v_actual := (v_r1_all - v_r1_test) + v_d_actual;
  v_pool_pure := v_r1_all + v_phone + v_legacy + v_d_actual;
  v_pool_settled := v_r1_all + v_phone + v_legacy - v_live_floor;
  -- The floors are booked charges: counted once, outside the x1.15 estimate margin.
  v_floor := v_live_floor + v_d_actual;
  v_r1_est := (v_actual - v_floor) * c_mult + v_floor;
  v_pool_est := (v_pool_pure - v_floor) * c_mult + v_floor;
  v_dashboard_applies := v_settings.dashboard_read_at is not null
    and date_trunc('month', v_settings.dashboard_read_at)::date = v_month;
  if v_dashboard_applies then
    v_baseline := coalesce(v_settings.dashboard_estimate_baseline, v_pool_settled);
    v_pool_guard := greatest(v_settings.dashboard_minutes,
                             v_settings.dashboard_minutes + (v_pool_pure - v_floor - v_baseline) * c_mult + v_floor,
                             v_pool_est);
  else
    v_pool_guard := v_pool_est;
  end if;

  v_used_post := v_used + v_d_used;
  v_holds_post := greatest(0, v_outstanding + v_d_hold);
  v_r1_committed := greatest(v_used_post, v_r1_est) + v_holds_post;
  v_pool_committed := v_pool_guard + greatest(0, v_used_post - v_r1_est) + v_holds_post;

  v_cloud := v_settings.livekit_target = 'cloud';
  v_r1_ok := v_r1_committed <= v_settings.monthly_cap_minutes;
  v_pool_ok := (not v_cloud) or v_pool_committed <= v_settings.pause_line_minutes;

  return jsonb_build_object(
    'month_start', v_month,
    'extra_hold', v_d_hold,
    'extra_used', v_d_used,
    'extra_actual', v_d_actual,
    'livekit_target', v_settings.livekit_target,
    'monthly_cap_minutes', v_settings.monthly_cap_minutes,
    'pause_line_minutes', v_settings.pause_line_minutes,
    'dashboard_minutes', v_settings.dashboard_minutes,
    'dashboard_read_at', v_settings.dashboard_read_at,
    'dashboard_estimate_baseline', v_settings.dashboard_estimate_baseline,
    'dashboard_applies', v_dashboard_applies,
    'r1_ledger_minutes', v_ledger,
    'r1_test_minutes', v_r1_test,
    'live_unmetered_sessions', v_live_unmetered,
    'live_unmetered_minutes', v_live_floor,
    'r1_actual', v_r1_all - v_r1_test,
    'phone_minutes', v_phone,
    'legacy_browser_minutes', v_legacy,
    'pool_pure', v_r1_all + v_phone + v_legacy,
    'pool_settled', v_pool_settled,
    'booked_minutes_used', v_booked,
    'uncounted_charges', v_ghost_month,
    'minutes_used', v_used,
    'restored_holds', v_restored,
    'outstanding_holds', v_outstanding,
    'r1_estimate', v_r1_est,
    'pool_estimate', v_pool_est,
    'pool_guard', v_pool_guard,
    'r1_committed', v_r1_committed,
    'pool_committed', v_pool_committed,
    'r1_headroom', v_settings.monthly_cap_minutes - v_r1_committed,
    'pool_headroom', v_settings.pause_line_minutes - v_pool_committed,
    'pool_check_applies', v_cloud,
    'r1_ok', v_r1_ok,
    'pool_ok', v_pool_ok,
    'admits', v_r1_ok and v_pool_ok
  );
end;
$$;

-- 0128 r1_refund_uncounted_charge.
create or replace function screening_v2.r1_refund_uncounted_charge(p_round_id uuid, p_now timestamptz default now())
returns numeric language plpgsql set search_path = pg_catalog, screening_v2 as $$
declare v_round screening_v2.interview_rounds%rowtype;
  v_hold numeric := screening_v2.r1_current_hold_minutes();
begin
  select * into v_round from screening_v2.interview_rounds where id = p_round_id;
  if not found or v_round.held_minutes <> 0 or v_round.charged_attempt_number <= v_round.attempts_counted
     or v_round.hold_month is null then return 0; end if;
  -- A live session may still be counted: the worker counts at TRANSITION, while the
  -- session is live (plan D1), so its 65 is not yet known to be uncounted. Without
  -- this guard a cancel during a live session would refund a real session's 65.
  if exists (select 1 from screening_v2.call_sessions s
              where s.interview_round_id = v_round.id and s.status in ('created', 'waiting', 'in_progress')) then return 0; end if;
  update screening_v2.r1_budget_month
     set minutes_used = greatest(0, minutes_used - v_hold), updated_at = p_now
   where month_start = v_round.hold_month;
  update screening_v2.interview_rounds set charged_attempt_number = attempts_counted where id = v_round.id;
  return v_hold;
end;
$$;

-- 0128 r1_send_round.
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
  if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then return jsonb_build_object('status','phone_engagement_active'); end if;
  if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then return jsonb_build_object('status','phone_assessment_pending'); end if;
  -- Fail closed: anything but an explicit true refuses.
  if coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then return jsonb_build_object('status','capacity_exhausted'); end if;
  insert into screening_v2.interview_rounds(id,candidate_id,role_id,kind,link_token_digest,expires_at,candidate_status_at_send,created_by,held_minutes,hold_month) values(v_round,p_candidate_id,p_role_id,'sales_r1',p_link_token_digest,p_expires_at,p_candidate_status_at_send,p_created_by,v_settings.admission_hold_minutes,v_month);
  update screening_v2.r1_budget_month set minutes_reserved=minutes_reserved+v_settings.admission_hold_minutes,updated_at=p_now where month_start=v_month;
  return jsonb_build_object('status','ok','id',v_round,'round_status','invited','expires_at',p_expires_at);
end;
$$;

-- 0131 r1_admit_attempt.
create or replace function screening_v2.r1_admit_attempt(p_round_id uuid,p_nonce_digest text,p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_round screening_v2.interview_rounds%rowtype; v_settings screening_v2.r1_settings%rowtype;
  v_month date:=date_trunc('month',p_now)::date; v_hold_month date; v_charge_month date; v_existing_hold numeric;
  v_attempt integer; v_persona text; v_session uuid:=gen_random_uuid();
  v_live_r1 integer; v_live_phone integer; v_restart boolean; v_fresh_charge boolean;
  -- ▼ 0131 concurrent-declare
  v_pool integer; v_limit integer;
  -- ▲ 0131 concurrent-declare
begin
  if p_nonce_digest is null or p_nonce_digest !~ '^[a-f0-9]{64}$' then return jsonb_build_object('status','invalid_nonce'); end if;
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found or not v_settings.enabled then return jsonb_build_object('status','disabled'); end if;
  if v_settings.paused then return jsonb_build_object('status','paused'); end if;
  -- Determine the immutable originating month before the budget/round locks.
  -- A retake creates its charge at admission, so its origin is now.
  select held_minutes, hold_month into v_existing_hold, v_hold_month from screening_v2.interview_rounds where id=p_round_id;
  if not found then return jsonb_build_object('status','round_not_found'); end if;
  if v_existing_hold = 0 then v_hold_month:=v_month;
  elsif v_hold_month is null then return jsonb_build_object('status','hold_month_missing'); end if;
  insert into screening_v2.r1_budget_month(month_start) values(v_hold_month) on conflict do nothing;
  perform 1 from screening_v2.r1_budget_month where month_start=v_hold_month for update;
  select * into v_round from screening_v2.interview_rounds where id=p_round_id for update;
  if not found then return jsonb_build_object('status','round_not_found'); end if;
  if v_round.status not in ('invited','in_progress') then return jsonb_build_object('status','round_not_admissible'); end if;
  if v_round.expires_at<=p_now then return jsonb_build_object('status','round_expired'); end if;
  if v_round.starts_used>=3 then return jsonb_build_object('status','starts_exhausted'); end if;
  if v_round.attempts_counted>=v_round.attempts_allowed then return jsonb_build_object('status','attempts_exhausted'); end if;
  if not exists(select 1 from screening_v2.roles r where r.id=v_round.role_id and r.interview_kind=v_round.kind) then return jsonb_build_object('status','r1_role_invalid'); end if;
  if not exists(select 1 from screening_v2.interview_round_consents c join screening_v2.interview_round_consent_templates t on t.id=c.template_id where c.round_id=v_round.id and c.withdrawn_at is null and c.granted_at<=p_now and t.is_active and t.version=(select max(x.version) from screening_v2.interview_round_consent_templates x where x.is_active) and t.required_consents <@ c.consents) then return jsonb_build_object('status','consent_missing'); end if;
  -- ▼ 0131 concurrent-limit
  -- The live R1 limit. Self-hosted: max_concurrent_sessions, never more than the browser worker
  -- pool has machines (one session per machine, 0079) and never less than 1, so a deployment with
  -- no registered pool keeps 0128's single slot. Cloud: 1 whatever the setting (its agent sessions
  -- are shared with phone; the live-phone check below is unchanged).
  if v_settings.livekit_target='r1' then
    select count(*) into v_pool from screening_v2.voice_worker_leases l where l.app='project-hello-voice' and l.pipeline='browser';
    v_limit:=least(coalesce(v_settings.max_concurrent_sessions,1),greatest(v_pool,1));
  else
    v_limit:=1;
  end if;
  -- Above 1, a round that already has a live session (a second tab without the rejoin nonce) is
  -- refused here, before uq_call_sessions_interview_round_live (0116) fails the INSERT below. At 1
  -- the live count refuses it first as r1_in_flight, exactly as 0128 did.
  if v_limit>1 and exists(select 1 from screening_v2.call_sessions s where s.interview_round_id=v_round.id and s.status in ('created','waiting','in_progress')) then return jsonb_build_object('status','round_live'); end if;
  -- ▲ 0131 concurrent-limit
  select count(*) into v_live_r1 from screening_v2.call_sessions s where s.interview_round_id is not null and s.status in ('created','waiting','in_progress');
  -- ▼ 0131 concurrent-gate
  if v_live_r1>=v_limit then return jsonb_build_object('status','r1_in_flight'); end if;
  -- ▲ 0131 concurrent-gate
  if v_settings.livekit_target='cloud' then
    select count(*) into v_live_phone from screening_v2.phone_call_attempts p where p.state in ('admitted','ringing','answered_unclassified','human','machine') and p.lease_expires_at>p_now;
    if v_live_phone>=4 then return jsonb_build_object('status','cloud_capacity_exhausted'); end if;
  end if;
  v_attempt:=v_round.attempts_counted+1;
  -- The marker, not the attempt rows, says whether this attempt number is charged.
  v_restart:=v_round.held_minutes=0 and v_round.charged_attempt_number>=v_attempt;
  v_fresh_charge:=v_round.held_minutes=0 and not v_restart;
  -- A hold or an uncounted charge belongs to the month that booked it; a fresh
  -- charge belongs to this one. So a link Sent in one month and started in the
  -- next converts a charge that is ALREADY in the Send month's minutes_used: the
  -- later month's allocation check adds no booked 65 for it (p_extra_used 0), and
  -- while the session is live it is absorbed by that month's greatest(booked,
  -- estimate). Mode A's allocation can therefore be exceeded by one session per
  -- link that straddles a month end, a bounded policy overshoot (links Sent in the
  -- last 72 hours of a month); the total across months is unchanged. The runbook
  -- states this, and the suite pins it.
  v_charge_month:=case when v_fresh_charge then v_month else coalesce(v_round.hold_month,v_month) end;
  if coalesce((screening_v2.r1_capacity_snapshot(p_now,
       case when v_fresh_charge then 0 else -v_settings.admission_hold_minutes end,
       case when v_charge_month=v_month then v_settings.admission_hold_minutes else 0 end,
       v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then return jsonb_build_object('status','capacity_exhausted'); end if;
  if v_round.held_minutes>0 then
    update screening_v2.r1_budget_month set minutes_reserved=greatest(0,minutes_reserved-v_round.held_minutes),minutes_used=minutes_used+v_round.held_minutes,starts_admitted=starts_admitted+1,updated_at=p_now where month_start=v_hold_month;
    update screening_v2.interview_rounds set held_minutes=0 where id=v_round.id;
  elsif v_fresh_charge then
    update screening_v2.r1_budget_month set minutes_used=minutes_used+v_settings.admission_hold_minutes,starts_admitted=starts_admitted+1,updated_at=p_now where month_start=v_hold_month;
  end if;
  select a.persona_id into v_persona from screening_v2.interview_round_attempts a where a.round_id=v_round.id and a.attempt_number=v_attempt and not a.counted order by a.created_at desc limit 1;
  if v_persona is null then select p.persona_id into v_persona from unnest(array['p1_career_switcher','p2_recent_grad','p3_data_analyst','p4_research_scholar']) p(persona_id) where not exists(select 1 from screening_v2.interview_round_attempts prior where prior.round_id=v_round.id and prior.counted and prior.persona_id=p.persona_id) order by random() limit 1; end if;
  insert into screening_v2.call_sessions(id,candidate_id,role_id,mode,provider,external_call_id,status,interview_round_id,owner_id) values(v_session,v_round.candidate_id,v_round.role_id,'browser','livekit','screening-'||v_session::text,'created',v_round.id,v_round.created_by);
  insert into screening_v2.interview_round_attempts(session_id,round_id,attempt_number,persona_id,nonce_digest) values(v_session,v_round.id,v_attempt,v_persona,p_nonce_digest);
  update screening_v2.interview_rounds set starts_used=starts_used+1,status='in_progress',version=version+1,charged_attempt_number=greatest(charged_attempt_number,v_attempt),hold_month=case when v_fresh_charge then v_hold_month else hold_month end,updated_at=p_now where id=v_round.id;
  return jsonb_build_object('status','ok','session_id',v_session,'attempt_number',v_attempt,'persona_id',v_persona);
end;
$$;

-- 0128 r1_transition_round.
create or replace function screening_v2.r1_transition_round(p_round_id uuid,p_action text,p_expected_version integer,p_link_token_digest text default null,p_expires_at timestamptz default null,p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare v_settings screening_v2.r1_settings%rowtype; v screening_v2.interview_rounds%rowtype;
  v_hold_minutes numeric; v_hold_month date; v_uncounted boolean;
begin
 -- This includes cancel and expiry, which release capacity.  Do not take the
 -- round lock first: admission takes settings -> budget -> round.
 select * into v_settings from screening_v2.r1_settings where singleton for update;
 select held_minutes, hold_month, charged_attempt_number > attempts_counted into v_hold_minutes, v_hold_month, v_uncounted
   from screening_v2.interview_rounds where id=p_round_id;
 if not found then return jsonb_build_object('status','version_conflict'); end if;
 if v_hold_minutes > 0 then
   if v_hold_month is null then return jsonb_build_object('status','hold_month_missing'); end if;
   perform 1 from screening_v2.r1_budget_month where month_start=v_hold_month for update;
   if not found then return jsonb_build_object('status','hold_month_missing'); end if;
 elsif v_uncounted and v_hold_month is not null then
   perform 1 from screening_v2.r1_budget_month where month_start=v_hold_month for update;
 end if;
 select * into v from screening_v2.interview_rounds where id=p_round_id for update;
 if not found or v.version <> p_expected_version then return jsonb_build_object('status','version_conflict'); end if;
 if p_action in ('cancel','expire') then
   if v.status in ('completed','expired','cancelled') then return jsonb_build_object('status','round_terminal'); end if;
   update screening_v2.interview_rounds set status=case when p_action='cancel' then 'cancelled' else 'expired' end,version=version+1,updated_at=p_now where id=v.id;
   if v.held_minutes > 0 then
     update screening_v2.r1_budget_month set minutes_reserved=greatest(0,minutes_reserved-v.held_minutes),updated_at=p_now where month_start=v.hold_month;
     update screening_v2.interview_rounds set held_minutes=0,updated_at=p_now where id=v.id;
   else
     perform screening_v2.r1_refund_uncounted_charge(v.id, p_now);
   end if;
   return jsonb_build_object('status','ok');
 end if;
 if p_action='reissue' then
   if v.status <> 'invited' or p_link_token_digest is null or p_expires_at <= p_now then return jsonb_build_object('status','round_terminal'); end if;
   -- A lapsed link's hold stopped counting before any sweep; reviving it adds 65 back.
   if v.held_minutes > 0 and v.expires_at <= p_now
      and coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then
     return jsonb_build_object('status','capacity_exhausted');
   end if;
   update screening_v2.interview_rounds set link_token_digest=p_link_token_digest,expires_at=p_expires_at,version=version+1,updated_at=p_now where id=v.id; return jsonb_build_object('status','ok');
 end if;
 if p_action='grant-retake' then
   -- A manual retake is only a final first attempt.  We require a completed round
   -- with exactly one COUNTED attempt; until score status is available this is intentionally
   -- the conservative gate rather than treating an active/invited row as final.
   -- (0126) The counted attempt's session no longer has to be `completed`. r1_settle_attempt
   -- counts a candidate_left or residency_timeout attempt that reached TRANSITION, its session
   -- ends `failed`, and the round closes with it; requiring a completed session answered
   -- retake_not_allowed for exactly the rounds that most need one, while HR's Grant retake
   -- button (which checks only the round status and the counts) was still offered.
   if v.status <> 'completed' or v.attempts_counted <> 1 or v.attempts_allowed <= 1
      or (select count(*) from screening_v2.interview_round_attempts a where a.round_id=v.id and a.counted) <> 1 then return jsonb_build_object('status','retake_not_allowed'); end if;
   update screening_v2.interview_rounds set status='invited',expires_at=p_expires_at,version=version+1,updated_at=p_now where id=v.id; return jsonb_build_object('status','ok');
 end if;
 return jsonb_build_object('status','invalid_action');
end;
$$;

-- 0143 r1_meet_public_refusal.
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
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link_mapping and m.status = 'enabled' and m.archived_at is null) then
    return 'mapping_unavailable';
  end if;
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
  if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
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

-- 0143 r1_meet_public_capacity.
create or replace function screening_v2.r1_meet_public_capacity(
  p_from timestamptz,
  p_to timestamptz,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_pool integer;
  v_limit integer;
  v_admits boolean;
  v_first date;
  v_last date;
  v_intervals jsonb;
  v_days jsonb;
begin
  if p_from is null or p_to is null or p_to <= p_from or p_to > p_from + interval '15 days' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'window');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('start_at', b.start_at, 'end_at', b.end_at)
                            order by b.start_at, b.end_at), '[]'::jsonb)
    into v_intervals
    from screening_v2.r1_meet_bookings b
   where b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')
     and b.start_at < p_to
     and b.end_at > p_from;

  v_first := (p_from at time zone 'Asia/Kolkata')::date;
  v_last := ((p_to - interval '1 microsecond') at time zone 'Asia/Kolkata')::date;
  select jsonb_agg(jsonb_build_object('ist_date', to_char(g.d, 'YYYY-MM-DD'))
                   || screening_v2.r1_meet_public_day_count(g.d, null)
                   order by g.d)
    into v_days
    from (select v_first + i as d from generate_series(0, v_last - v_first) i) g;

  select * into v_settings from screening_v2.r1_settings where singleton;
  if not found then
    return jsonb_build_object('status', 'ok', 'enabled', false, 'paused', false, 'admits', false,
                              'effective_concurrency', 1, 'intervals', v_intervals,
                              'day_counts', v_days);
  end if;
  -- copied from r1_admit_attempt (0131 concurrent-limit)
  if v_settings.livekit_target='r1' then
    select count(*) into v_pool from screening_v2.voice_worker_leases l where l.app='project-hello-voice' and l.pipeline='browser';
    v_limit:=least(coalesce(v_settings.max_concurrent_sessions,1),greatest(v_pool,1));
  else
    v_limit:=1;
  end if;
  -- copied from r1_send_round (0128) capacity
  v_admits := coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false);
  return jsonb_build_object('status', 'ok', 'enabled', v_settings.enabled,
                            'paused', v_settings.paused, 'admits', v_admits,
                            'effective_concurrency', v_limit, 'intervals', v_intervals,
                            'day_counts', v_days);
end;
$$;

-- §4. The activation / rollback transaction. Answers:
--   ok (+changed true, previous_hold_minutes, hold_minutes, repriced_holds, repriced_charges,
--       monthly_cap_minutes, admits, capacity_exhausted, r1_headroom)
--   ok (+changed false, hold_minutes)     the target is already in force: nothing changes
--   hold_conflict (+hold_minutes)         the current hold is neither expected nor target
--   not_paused | sessions_live (+live_sessions) | attempts_unsettled (+unsettled_attempts)
--   | meet_live (+live_bookings)
--   settings_missing | invalid_request
-- `capacity_exhausted` reports, for p_now's month, that one more Send at the new hold no longer
-- fits after the re-pricing. It is reported, never fixed: the allocation is not raised.
create or replace function screening_v2.r1_set_admission_hold(
  p_expected_hold integer,
  p_target_hold integer,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_settings screening_v2.r1_settings%rowtype;
  v_delta integer;
  v_live integer;
  v_unsettled integer;
  v_meet_live integer;
  v_holds integer;
  v_charges integer;
  v_snapshot jsonb;
  v_admits boolean;
begin
  if p_expected_hold is null or p_target_hold is null or p_now is null
     or p_expected_hold not in (65, 85) or p_target_hold not in (65, 85) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- The first lock of every capacity writer (Send, admission, cancel, expiry, reissue, refund):
  -- while it is held none of them can book, release or refund.
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then
    return jsonb_build_object('status', 'settings_missing');
  end if;
  if v_settings.admission_hold_minutes = p_target_hold then
    return jsonb_build_object('status', 'ok', 'changed', false, 'hold_minutes', p_target_hold);
  end if;
  if v_settings.admission_hold_minutes <> p_expected_hold then
    return jsonb_build_object('status', 'hold_conflict', 'hold_minutes', v_settings.admission_hold_minutes);
  end if;
  if not v_settings.paused then
    return jsonb_build_object('status', 'not_paused', 'hold_minutes', v_settings.admission_hold_minutes);
  end if;
  -- A live session's charge was booked at the old hold and its floor would read the new one, and
  -- whether it counts is not yet known (the 0128 reason): refuse until it ends.
  select count(*) into v_live
    from screening_v2.call_sessions s
   where s.interview_round_id is not null and s.status in ('created', 'waiting', 'in_progress');
  if v_live > 0 then
    return jsonb_build_object('status', 'sessions_live', 'live_sessions', v_live);
  end if;
  -- A session that has just ended may not be settled yet: its charge looks uncounted, but the
  -- worker's r1_settle_attempt may still count it. Re-priced now, a session that ran at the old
  -- hold would stay booked at the new one once counted (-20 on rollback: a silent allocation
  -- increase). Refuse until it is settled; an attempt that ended more than 15 minutes ago is
  -- left to the re-pricing (an orphan whose outcome was never recorded is uncounted for good).
  select count(*) into v_unsettled
    from screening_v2.interview_round_attempts a
    join screening_v2.interview_rounds r on r.id = a.round_id
    join screening_v2.call_sessions s on s.id = a.session_id
   where a.outcome is null
     and r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted
     and a.attempt_number > r.attempts_counted
     and coalesce(s.ended_at, s.updated_at) > p_now - interval '15 minutes';
  if v_unsettled > 0 then
    return jsonb_build_object('status', 'attempts_unsettled', 'unsettled_attempts', v_unsettled);
  end if;
  -- A Meet bot that is joining, or a call in progress, may be about to open a session.
  select count(*) into v_meet_live
    from screening_v2.r1_meet_bookings b
   where b.status in ('bot_joining', 'human_present', 'in_call');
  if v_meet_live > 0 then
    return jsonb_build_object('status', 'meet_live', 'live_bookings', v_meet_live);
  end if;

  v_delta := p_target_hold - p_expected_hold;
  -- Lock order: settings (held), then every month that booked a hold or an uncounted charge, in
  -- month order, then those rounds, in id order.
  perform 1 from screening_v2.r1_budget_month b
   where b.month_start in (select r.hold_month from screening_v2.interview_rounds r
                            where r.hold_month is not null
                              and (r.held_minutes > 0 or r.charged_attempt_number > r.attempts_counted))
   order by b.month_start
   for update;
  perform 1 from screening_v2.interview_rounds r
   where r.held_minutes > 0
      or (r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted and r.hold_month is not null)
   order by r.id
   for update;

  -- Outstanding Send holds: the month that booked each one reserves the difference.
  select count(*) into v_holds from screening_v2.interview_rounds r where r.held_minutes = p_expected_hold;
  update screening_v2.r1_budget_month b
     set minutes_reserved = greatest(0, b.minutes_reserved + v_delta * h.n), updated_at = p_now
    from (select r.hold_month, count(*) as n from screening_v2.interview_rounds r
           where r.held_minutes = p_expected_hold and r.hold_month is not null
           group by r.hold_month) h
   where b.month_start = h.hold_month;
  update screening_v2.interview_rounds set held_minutes = p_target_hold where held_minutes = p_expected_hold;

  -- Uncounted charges kept for a link (refunded at the new hold from now on): the month that
  -- booked each one uses the difference. A counted charge is spent and is left alone.
  select count(*) into v_charges
    from screening_v2.interview_rounds r
   where r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted and r.hold_month is not null;
  update screening_v2.r1_budget_month b
     set minutes_used = greatest(0, b.minutes_used + v_delta * u.n), updated_at = p_now
    from (select r.hold_month, count(*) as n from screening_v2.interview_rounds r
           where r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted and r.hold_month is not null
           group by r.hold_month) u
   where b.month_start = u.hold_month;

  -- The hold itself. updated_by is cleared so the settings audit records the system, not the
  -- last HR editor, as the actor of this change. The guard trigger (below) refuses any other
  -- change of the hold; this transaction-local marker is the one way past it, cleared at once.
  perform set_config('screening_v2.r1_hold_change', 'on', true);
  update screening_v2.r1_settings
     set admission_hold_minutes = p_target_hold, updated_by = null, updated_at = p_now
   where singleton;
  perform set_config('screening_v2.r1_hold_change', 'off', true);

  v_snapshot := screening_v2.r1_capacity_snapshot(p_now, p_target_hold);
  v_admits := coalesce((v_snapshot->>'admits')::boolean, false);
  return jsonb_build_object(
    'status', 'ok',
    'changed', true,
    'previous_hold_minutes', p_expected_hold,
    'hold_minutes', p_target_hold,
    'repriced_holds', v_holds,
    'repriced_charges', v_charges,
    'monthly_cap_minutes', v_settings.monthly_cap_minutes,
    'admits', v_admits,
    'capacity_exhausted', not v_admits,
    'r1_headroom', v_snapshot->'r1_headroom'
  );
end;
$$;

-- §5. Before 0147 the CHECK allowed only 65, so no hand-made UPDATE could change the hold. Now that
-- it allows 85, a direct `update r1_settings set admission_hold_minutes = 85` would leave every
-- outstanding hold and uncounted charge priced at 65. This trigger refuses any change of the hold
-- to a CHECK-valid value unless r1_set_admission_hold makes it (an invalid value still meets the
-- named CHECK, as before). It is a guard against accidents, not a privilege boundary: only the
-- owner and service_role can write r1_settings at all.
create or replace function screening_v2.r1_guard_admission_hold_change()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  if coalesce(current_setting('screening_v2.r1_hold_change', true), '') <> 'on' then
    raise exception 'r1_settings.admission_hold_minutes changes only through screening_v2.r1_set_admission_hold'
      using errcode = '55000';
  end if;
  return new;
end;
$$;
drop trigger if exists trg_r1_settings_hold_guarded on screening_v2.r1_settings;
create trigger trg_r1_settings_hold_guarded
  before update of admission_hold_minutes on screening_v2.r1_settings
  for each row
  when (new.admission_hold_minutes is distinct from old.admission_hold_minutes
        and new.admission_hold_minutes in (65, 85))
  execute function screening_v2.r1_guard_admission_hold_change();

comment on function screening_v2.r1_current_hold_minutes() is
  'M037 internal: the selected admission hold (r1_settings.admission_hold_minutes; 65 when the row '
  'is missing). Read by the capacity view and the refund. service_role only (the view runs as its caller).';
comment on function screening_v2.r1_usage_max_seconds() is
  'M037 internal: the largest candidate/agent/manual_test ledger row r1_record_usage accepts: 2490 '
  'at hold 85 (staged), otherwise 2190 (legacy, 0128). service_role only.';
comment on function screening_v2.r1_set_admission_hold(integer, integer, timestamptz) is
  'M037: the paused, idempotent activation (65 -> 85) and rollback (85 -> 65) of the R1 admission '
  'hold, re-pricing outstanding holds and uncounted charges in their own months. Owner only: no '
  'EXECUTE for any API role.';
comment on function screening_v2.r1_meet_public_capacity(timestamptz, timestamptz, timestamptz) is
  'M035: read only. For a window of at most 15 days: the live booking intervals (no ids), the '
  'IST-day counts (total, public), the 0131 effective concurrency, whether one more round at the '
  'current admission hold fits (admits, 0147) and the enabled and paused settings. Answers ok | '
  'invalid_request (+field). Service-role only.';

revoke all on function screening_v2.r1_current_hold_minutes() from public, anon, authenticated;
grant execute on function screening_v2.r1_current_hold_minutes() to service_role;
revoke all on function screening_v2.r1_usage_max_seconds() from public, anon, authenticated;
grant execute on function screening_v2.r1_usage_max_seconds() to service_role;
revoke all on function screening_v2.r1_set_admission_hold(integer, integer, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_guard_admission_hold_change() from public, anon, authenticated;
revoke all on function screening_v2.r1_record_usage(uuid,uuid,text,text,numeric,text,timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_record_usage(uuid,uuid,text,text,numeric,text,timestamptz) to service_role;
revoke all on function screening_v2.r1_capacity_snapshot(timestamptz,numeric,numeric,numeric) from public, anon, authenticated;
grant execute on function screening_v2.r1_capacity_snapshot(timestamptz,numeric,numeric,numeric) to service_role;
revoke all on function screening_v2.r1_refund_uncounted_charge(uuid,timestamptz) from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz) to service_role;
revoke all on function screening_v2.r1_admit_attempt(uuid,text,timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_admit_attempt(uuid,text,timestamptz) to service_role;
revoke all on function screening_v2.r1_transition_round(uuid,text,integer,text,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_transition_round(uuid,text,integer,text,timestamptz,timestamptz) to service_role;
revoke all on function screening_v2.r1_meet_public_refusal(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_meet_public_capacity(timestamptz, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_capacity(timestamptz, timestamptz, timestamptz)
  to service_role;
-- CREATE OR REPLACE VIEW keeps the ACL; restated so the contract is local (read-only).
revoke all on screening_v2.v_webrtc_minutes_estimate from public, anon, authenticated, service_role;
grant select on screening_v2.v_webrtc_minutes_estimate to service_role;
notify pgrst, 'reload schema';
