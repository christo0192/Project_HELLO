-- =====================================================================
-- 0232 LiveKit Cloud usage warning (PR-1 of the self-hosted phone server plan)
--
-- WHAT. (1) phone_call_attempts.livekit_target: which LiveKit server carried an
-- attempt. Nullable, no default, NO WRITER in this migration or its PR: every
-- row reads null = LiveKit Cloud. A later PR stamps 'selfhost'. (2) The usage
-- settings singleton (allowances, thresholds, the calibrated start-up seconds).
-- (3) livekit_cloud_phone_usage(): month-to-date phone minutes on LiveKit Cloud.
--
-- CALIBRATION. 1 Dec - 22 Dec 2026 08:27 UTC against LiveKit's own dashboard
-- (SIP 2,979, WebRTC 5,091): this exact expression gives SIP 2,942 (-1.3 %) and,
-- with phone_startup_seconds = 19, WebRTC 5,113 (+0.4 %). The 19 belongs to THIS
-- expression (each row floored at 0 and capped at 3600 s): without the floor the
-- best constant is 16, with it 16 over-counts by 4.9 % because about 925 attempts a
-- month live about 1 s (infra deferrals that never reach a room).
--
-- DEPLOY. Additive: one nullable column (metadata only), one CHECK added NOT VALID
-- then validated, one new table, one new function. The whole file runs in one
-- transaction; the ALTER on phone_call_attempts takes ACCESS EXCLUSIVE for the
-- column add and the validation scan (milliseconds at today's row count) and gives
-- up after 10 s instead of queueing every dial write behind it.
-- Merge outside the 09:00-21:00 IST calling window, with 0 live calls and 10 quiet
-- minutes. No custom SET clause (the migration role is not a superuser).
-- Forward only, re-runnable.
--
-- ROLLBACK. Nothing reads the column but this function. To retire the feature,
-- revert the API/web code; the table, function and null column are inert.
-- =====================================================================

set local lock_timeout = '10s';

-- 1. The server stamp (no writer yet).
alter table screening_v2.phone_call_attempts
  add column if not exists livekit_target text;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conname = 'chk_phone_call_attempts_livekit_target'
       and conrelid = 'screening_v2.phone_call_attempts'::regclass
  ) then
    alter table screening_v2.phone_call_attempts
      add constraint chk_phone_call_attempts_livekit_target
      check (livekit_target is null or livekit_target in ('cloud', 'selfhost')) not valid;
  end if;
end
$$;

alter table screening_v2.phone_call_attempts
  validate constraint chk_phone_call_attempts_livekit_target;

comment on column screening_v2.phone_call_attempts.livekit_target is
  'Which LiveKit server carried this attempt: null or cloud = LiveKit Cloud, selfhost = our own server. '
  'No writer as of 0232. Read by livekit_cloud_phone_usage.';

-- 2. Allowances, thresholds and the calibrated start-up seconds.
create table if not exists screening_v2.livekit_usage_settings (
  singleton                boolean     primary key default true,
  plan_label               text        not null default 'ship',
  webrtc_allowance_minutes integer     not null default 150000,
  sip_allowance_minutes    integer     not null default 5000,
  warn_percent             smallint    not null default 70,
  alert_percent            smallint    not null default 90,
  phone_startup_seconds    smallint    not null default 19,
  updated_at               timestamptz not null default now(),
  updated_by               text        not null default 'migration',
  constraint chk_lus_singleton check (singleton),
  constraint chk_lus_plan      check (plan_label in ('build', 'ship', 'custom')),
  constraint chk_lus_webrtc    check (webrtc_allowance_minutes between 1 and 100000000),
  constraint chk_lus_sip       check (sip_allowance_minutes between 1 and 100000000),
  constraint chk_lus_percents  check (warn_percent between 1 and 99
                                      and alert_percent between 1 and 99
                                      and warn_percent < alert_percent),
  constraint chk_lus_startup   check (phone_startup_seconds between 0 and 120),
  constraint chk_lus_actor     check (updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

insert into screening_v2.livekit_usage_settings (singleton) values (true)
  on conflict (singleton) do nothing;

alter table screening_v2.livekit_usage_settings enable row level security;
revoke all on table screening_v2.livekit_usage_settings from public, anon, authenticated;
grant select on table screening_v2.livekit_usage_settings to service_role;

comment on table screening_v2.livekit_usage_settings is
  'LiveKit Cloud plan allowances and warning thresholds (one row). Changed by an operator with SQL '
  'when the plan changes. phone_startup_seconds is calibrated for livekit_cloud_phone_usage.';

-- 3. The meter.
create or replace function screening_v2.livekit_cloud_phone_usage(
  p_month_start date,
  p_now         timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lo      timestamptz;
  v_hi      timestamptz;
  v_startup integer;
  v_out     jsonb;
begin
  if p_month_start is null or p_now is null
     or date_trunc('month', p_month_start)::date <> p_month_start then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select s.phone_startup_seconds into v_startup
    from screening_v2.livekit_usage_settings s
   where s.singleton;
  if v_startup is null then
    return jsonb_build_object('status', 'settings_missing');
  end if;

  v_lo := p_month_start::timestamp at time zone 'UTC';
  v_hi := (p_month_start + interval '1 month')::timestamp at time zone 'UTC';

  with a as (
    select x.created_at,
           x.answered_at,
           coalesce(
             x.observed_ended_at,
             x.ended_at,
             case when x.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                   and x.lease_expires_at > p_now
                  then p_now end
           ) as end_at,
           (x.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
             and x.lease_expires_at > p_now
             and x.observed_ended_at is null and x.ended_at is null) as is_live
      from screening_v2.phone_call_attempts x
     where x.created_at >= v_lo
       and x.created_at <  v_hi
       and x.livekit_target is distinct from 'selfhost'
  )
  select jsonb_build_object(
           'status',        'ok',
           'month_start',   p_month_start,
           'startup_seconds', v_startup,
           'sip_seconds',   coalesce(sum(least(3600, greatest(0,
                               extract(epoch from (a.end_at - a.answered_at)))))
                               filter (where a.answered_at is not null and a.end_at is not null), 0),
           'webrtc_seconds', coalesce(sum(least(3600, greatest(0,
                               extract(epoch from (a.end_at - a.created_at)) - v_startup)))
                               filter (where a.end_at is not null), 0),
           'cloud_calls',   count(*) filter (where a.end_at is not null
                               and extract(epoch from (a.end_at - a.created_at)) > v_startup),
           'live_calls',    count(*) filter (where a.is_live)
         )
    into v_out
    from a;

  return v_out;
end;
$$;

revoke all on function screening_v2.livekit_cloud_phone_usage(date, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.livekit_cloud_phone_usage(date, timestamptz)
  to service_role;

comment on function screening_v2.livekit_cloud_phone_usage(date, timestamptz) is
  'Month-to-date LiveKit Cloud phone usage (UTC calendar month by attempt start). '
  'Counts attempts not stamped selfhost. SIP = answered to end; WebRTC = attempt life minus '
  'phone_startup_seconds, each row floored at 0 and capped at 3600 s. Returns '
  '{status, month_start, startup_seconds, sip_seconds, webrtc_seconds, cloud_calls, live_calls} '
  'or {status: invalid_request | settings_missing}.';

notify pgrst, 'reload schema';
