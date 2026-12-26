-- =====================================================================
-- 0258_phone_inbound_server.sql: the server that answers inbound calls sleeps, and wakes for a call
--
-- WHY. Calls that reach us are few. The machine that answers them is suspended (its memory is kept) and is
-- started when a call comes in, instead of running all day.
--
-- WHAT THIS ADDS.
--   * phone_inbound_server: one row per machine of the inbound app. It says who holds the machine and in
--     which phase it is. The row is the only authority: a call may use the machine only after a claim here,
--     and the machine may be suspended only while the row holds no claim.
--   * The bodies of 0256's two hooks, phone_inbound_server_take and phone_inbound_server_release.
--   * phone_inbound_wake: the claim taken early, beside phone_inbound_answer, so the machine wakes while the
--     answer is still being worked out. Both use the same call id, so the order does not matter.
--   * phone_inbound_server_post: every message of the worker. phone_inbound_server_sweep: the 60-second
--     check that repairs whatever does not fit. phone_inbound_server_health: codes and numbers for a person.
--   * phone_inbound_pilot: at most five digests of the numbers that may reach the bot during the pilot.
--
-- WHO WRITES WHICH PHASE. `loading`, `parked`, `registered`, `finishing`: a message of the worker.
-- `suspending`: the worker's question, only without a claim. `suspended`: the API after Fly confirmed it, or
-- the sweep. `claimed`: a take. `stopped`: the sweep. A release puts back the phase and the time that were
-- there before the take, so a claim that comes and goes never hides how long the machine has been awake.
--
-- NO STATE IS FINAL. A claim that did not become `registered` within 20 seconds is void: the next take uses
-- the machine, the worker is told there is no claim, and the sweep clears it. `suspending` counts as asleep
-- after 30 seconds. The sweep compares every row with what Fly says and repairs the row, never the call: a
-- machine with a live inbound attempt, or one that ended less than five minutes ago, is never stopped.
--
-- LOCKS. The dialler's admission lock, then this row, then the engagement row. The worker's messages, the
-- claim and the sweep lock this row only. Every wait on this row is at most 300 ms; the sweep passes over a
-- row that is being written.
--
-- PRIVACY. No number and no name: a call id is a random id 0250 already stores. The pilot table holds
-- digests only, and phone_inbound_pilot_add reads the number from the candidate record inside SQL.
--
-- DEPLOY. New tables and functions only, apart from the two hooks. With no row in phone_inbound_server a take
-- answers false and the caller hears the recorded message. Inbound stays off through phone_dial_rules.
-- The migration role is not a superuser: the only SET clauses are search_path, lock_timeout and
-- statement_timeout.
--
-- ROLLBACK, with no deploy: update screening_v2.phone_dial_rules set inbound_bot_on = false.
-- =====================================================================

set local lock_timeout = '5s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Tables.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_inbound_server (
  machine_id              text        primary key,
  boot_id                 text        null,
  phase                   text        not null,
  phase_at                timestamptz not null,
  claim_call_uuid         text        null,
  claim_kind              text        null,
  claimed_at              timestamptz null,
  claim_prev_phase        text        null,
  claim_prev_phase_at     timestamptz null,
  last_post_at            timestamptz null,
  last_start_at           timestamptz null,
  start_tries             integer     not null default 0,
  want_start              boolean     not null default false,
  restarts_hour           integer     not null default 0,
  restart_at              timestamptz null,
  awake_since             timestamptz null,
  idle_since              timestamptz null,
  awake_day               date        null,
  awake_seconds           integer     not null default 0,
  claim_seen_ms           integer     null,
  last_wake_ms            integer     null,
  last_leave_code         text        null,
  last_check_at           timestamptz null,
  last_check_ok           boolean     null,
  last_check_code         text        null,
  unclaimable_since       timestamptz null,
  unclaimable_day         date        null,
  unclaimable_max_seconds integer     not null default 0,
  alarm                   text        null,
  alarm_at                timestamptz null,
  fly_auth_failed_at      timestamptz null,
  refused_since           timestamptz null,
  refused_tries           integer     not null default 0,
  last_refused_status     integer     null,
  refused_times           timestamptz[] not null default '{}',
  updated_at              timestamptz not null,
  constraint chk_phone_inbound_server_machine check (machine_id ~ '^[a-z0-9]{6,32}$'),
  constraint chk_phone_inbound_server_boot check (boot_id is null or boot_id ~ '^[0-9a-f-]{8,64}$'),
  constraint chk_phone_inbound_server_phase check (phase in (
    'loading','parked','suspending','suspended','claimed','registered','finishing','stopped')),
  constraint chk_phone_inbound_server_prev check (
    claim_prev_phase is null or claim_prev_phase in ('parked','suspended')),
  constraint chk_phone_inbound_server_claim check (
    (claim_call_uuid is null and claim_kind is null and claimed_at is null)
    or (claim_call_uuid is not null and claimed_at is not null and claim_kind in ('call','check'))),
  constraint chk_phone_inbound_server_claimed check (phase <> 'claimed' or claim_call_uuid is not null),
  constraint chk_phone_inbound_server_codes check (
    (last_leave_code is null or last_leave_code ~ '^[a-z0-9_]{1,40}$')
    and (last_check_code is null or last_check_code ~ '^[a-z0-9_]{1,40}$')
    and (alarm is null or alarm ~ '^[a-z0-9_]{1,40}$'))
);
-- One call holds at most one machine.
create unique index if not exists uq_phone_inbound_server_claim
  on screening_v2.phone_inbound_server (claim_call_uuid) where claim_call_uuid is not null;

comment on table screening_v2.phone_inbound_server is
  '0258: one row per machine of the inbound call app: its phase and the call that holds it. Written only by '
  'the functions of 0258. No personal data. Service-role-only.';
comment on column screening_v2.phone_inbound_server.claim_prev_phase is
  '0258: the phase (with claim_prev_phase_at) a release puts back.';
comment on column screening_v2.phone_inbound_server.last_wake_ms is
  '0258: from the claim to the worker being connected, for the last call. claim_seen_ms is the part up to '
  'the first message of the woken worker.';
comment on column screening_v2.phone_inbound_server.idle_since is
  '0258: awake since then with no call and no sleep, whatever the phase was in between.';
comment on column screening_v2.phone_inbound_server.refused_since is
  '0258: the first start Fly refused since the worker was last heard, with refused_tries of them. refused_times '
  'keeps those of the last 24 hours, at most 100. last_refused_status is empty when Fly gave no answer.';
comment on column screening_v2.phone_inbound_server.unclaimable_max_seconds is
  '0258: the longest stretch of unclaimable_day (IST, 09:00 to 21:00) in which the machine was loading, '
  'falling asleep, finishing or stopped. Time spent on a call is not counted.';

create table if not exists screening_v2.phone_inbound_pilot (
  caller_sha256 text        primary key,
  added_at      timestamptz not null,
  expires_at    timestamptz not null,
  constraint chk_phone_inbound_pilot_digest check (caller_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_phone_inbound_pilot_dates check (expires_at > added_at)
);
comment on table screening_v2.phone_inbound_pilot is
  '0258: digests of the numbers that reach the bot while inbound runs as a pilot; at most five, each for 14 '
  'days. Written only by phone_inbound_pilot_add and phone_inbound_pilot_clear. Service-role-only.';

alter table screening_v2.phone_inbound_server enable row level security;
alter table screening_v2.phone_inbound_pilot enable row level security;
revoke all on table screening_v2.phone_inbound_server from public, anon, authenticated;
revoke all on table screening_v2.phone_inbound_pilot from public, anon, authenticated;
grant select, insert, update, delete on table screening_v2.phone_inbound_server to service_role;
grant select, insert, update, delete on table screening_v2.phone_inbound_pilot to service_role;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Limits, and the two clocks every row carries.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A claim that is not `registered` by then is void.
create or replace function screening_v2.phone_inbound_claim_ttl()
returns interval language sql immutable security definer set search_path = pg_catalog, screening_v2
as $$ select interval '20 seconds' $$;
-- Longer than the API's own wait for the suspend (20 s) plus its two tries of the call.
create or replace function screening_v2.phone_inbound_suspend_ttl()
returns interval language sql immutable security definer set search_path = pg_catalog, screening_v2
as $$ select interval '30 seconds' $$;

-- Seconds of [p_from, p_to] inside 09:00 to 21:00 IST of the day p_to falls on.
create or replace function screening_v2.phone_inbound_calling_seconds(p_from timestamptz, p_to timestamptz)
returns integer
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select greatest(0, extract(epoch from
           least(p_to, (d.day + time '21:00') at time zone 'Asia/Kolkata')
         - greatest(p_from, (d.day + time '09:00') at time zone 'Asia/Kolkata')))::integer
    from (select (p_to at time zone 'Asia/Kolkata')::date as day) d;
$$;

-- Awake seconds and the longest unclaimable stretch follow from the phase alone, whoever changed it. Every
-- writer sets updated_at to its own p_now; this trigger reads no clock.
create or replace function screening_v2.phone_inbound_server_clocks()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_day date := (new.updated_at at time zone 'Asia/Kolkata')::date;
begin
  if new.phase in ('suspended','stopped') then
    if new.awake_since is not null then
      if new.awake_day is distinct from v_day then
        new.awake_day := v_day;
        new.awake_seconds := 0;
      end if;
      new.awake_seconds := new.awake_seconds
        + greatest(0, extract(epoch from new.updated_at - new.awake_since))::integer;
      new.awake_since := null;
    end if;
    new.idle_since := null;
  elsif new.awake_since is null then
    new.awake_since := new.updated_at;
  end if;
  if new.phase not in ('suspended','stopped') then
    new.idle_since := coalesce(new.idle_since, new.updated_at);
  end if;

  if new.phase in ('loading','suspending','finishing','stopped') then
    new.unclaimable_since := coalesce(new.unclaimable_since, new.updated_at);
  elsif new.unclaimable_since is not null then
    if new.unclaimable_day is distinct from v_day then
      new.unclaimable_day := v_day;
      new.unclaimable_max_seconds := 0;
    end if;
    new.unclaimable_max_seconds := greatest(new.unclaimable_max_seconds,
      screening_v2.phone_inbound_calling_seconds(new.unclaimable_since, new.updated_at));
    new.unclaimable_since := null;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_phone_inbound_server_clocks on screening_v2.phone_inbound_server;
create trigger trg_phone_inbound_server_clocks
  before insert or update on screening_v2.phone_inbound_server
  for each row execute function screening_v2.phone_inbound_server_clocks();

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The claim.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- True when this call has the machine. The same call id gets its own claim back, also when its other
-- request commits while this one waits for the row (the condition is checked again on the new row).
-- The lock limit is a clause of the function, not a statement in it: phone_inbound_answer calls this under
-- the admission lock and goes on to lock an engagement, which must keep its own limit.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
returns boolean
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
declare
  v screening_v2.phone_inbound_server%rowtype;
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now)
     or p_call_uuid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  select * into v
    from screening_v2.phone_inbound_server s
   where s.claim_call_uuid = p_call_uuid
      or (s.claim_call_uuid is null and s.phase in ('parked','suspended'))
      or (s.phase = 'claimed' and s.claimed_at <= p_now - screening_v2.phone_inbound_claim_ttl())
      or (s.phase = 'suspending' and s.claim_call_uuid is null
          and s.phase_at <= p_now - screening_v2.phone_inbound_suspend_ttl())
   order by s.claim_call_uuid is not distinct from p_call_uuid desc, s.phase = 'parked' desc, s.machine_id
   limit 1
   for update;
  if not found then
    return false;
  end if;
  if v.claim_call_uuid is not distinct from p_call_uuid then
    return true;
  end if;
  update screening_v2.phone_inbound_server s
     set claim_call_uuid     = p_call_uuid,
         claim_kind          = 'call',
         claimed_at          = p_now,
         -- A void claim keeps what it had replaced; a stale `suspending` counts as asleep.
         claim_prev_phase    = case when s.phase = 'claimed' then coalesce(s.claim_prev_phase, 'suspended')
                                    when s.phase = 'suspending' then 'suspended'
                                    else s.phase end,
         claim_prev_phase_at = case when s.phase = 'claimed' then coalesce(s.claim_prev_phase_at, s.phase_at)
                                    else s.phase_at end,
         claim_seen_ms       = null,
         phase               = 'claimed',
         phase_at            = p_now,
         last_start_at       = p_now,
         updated_at          = p_now
   where s.machine_id = v.machine_id;
  return true;
exception
  when lock_not_available or deadlock_detected then
    return false;
end;
$$;
comment on function screening_v2.phone_inbound_server_take(text, timestamptz) is
  '0258: takes the inbound server for this call. False = the caller hears the recorded message. The API '
  'always sends a Fly start after a true answer: the row never says whether the machine is awake.';

-- Gives the machine back. After `registered` only the claim goes: the worker may be on the call, so the
-- phase stays, nothing else can take the machine, and the worker leaves by itself when no job comes.
-- The hook of 0256 gets no time and no phone function reads the clock, so updated_at stays that of the claim:
-- the count of awake seconds misses the seconds in between, nothing else reads it.
create or replace function screening_v2.phone_inbound_server_release(p_call_uuid text)
returns void
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
begin
  update screening_v2.phone_inbound_server s
     set phase               = case when s.phase = 'claimed' then coalesce(s.claim_prev_phase, 'suspended') else s.phase end,
         phase_at            = case when s.phase = 'claimed' then coalesce(s.claim_prev_phase_at, s.phase_at) else s.phase_at end,
         claim_call_uuid     = null,
         claim_kind          = null,
         claimed_at          = null,
         claim_prev_phase    = null,
         claim_prev_phase_at = null
   where s.claim_call_uuid = p_call_uuid
     and s.claim_kind = 'call';
end;
$$;
comment on function screening_v2.phone_inbound_server_release(text) is
  '0258: gives back the server phone_inbound_server_take took for this call. Safe to repeat; never ends a call.';

-- The early claim: {"status":"claimed","machine_id":...} | {"status":"busy"|"refused"|"invalid"}. It asks the
-- things that need no lock before it takes the machine, so nobody unknown wakes it: the switch, the hours,
-- and whether any candidate has this number. Every other rule belongs to phone_inbound_answer, beside it.
create or replace function screening_v2.phone_inbound_wake(p_call_uuid text, p_from text, p_now timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set statement_timeout = '1000ms'
as $$
declare
  v_sha text;
begin
  if p_call_uuid is null or p_now is null or not isfinite(p_now)
     or p_call_uuid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('status', 'invalid');
  end if;
  if p_from is null or p_from !~ '^\+91[6-9][0-9]{9}$'
     or not coalesce((select r.inbound_bot_on from screening_v2.phone_dial_rules r where r.id), false)
     or not screening_v2.phone_ist_window_open(p_now)
     or not exists (select 1 from screening_v2.candidates c where c.phone_e164 = p_from) then
    return jsonb_build_object('status', 'refused');
  end if;
  -- The two limits of phone_inbound_answer, so that nobody can keep the machine awake by calling again and
  -- again. The hour is counted in one place for both (0256): only calls of numbers we know, each at most six
  -- times, or one caller could shut the line for everybody. The answer writes this call's own row at the same
  -- time, so that row is never counted. As there, a
  -- phone on the pilot list is ours and only the limit for all callers holds it.
  v_sha := screening_v2.sha256_hex(p_from);
  if screening_v2.phone_inbound_hour_full(p_call_uuid, p_now)
     or (not exists (select 1 from screening_v2.phone_inbound_pilot l
                      where l.caller_sha256 = v_sha and l.expires_at > p_now)
         and (select count(*) from screening_v2.phone_inbound_calls i
               where i.caller_sha256 = v_sha and i.created_at > p_now - interval '24 hours'
                 and i.plivo_call_uuid <> p_call_uuid) >= 6) then
    return jsonb_build_object('status', 'refused');
  end if;
  if not screening_v2.phone_inbound_server_take(p_call_uuid, p_now) then
    return jsonb_build_object('status', 'busy');
  end if;
  return jsonb_build_object('status', 'claimed', 'machine_id',
    (select s.machine_id from screening_v2.phone_inbound_server s where s.claim_call_uuid = p_call_uuid));
end;
$$;
comment on function screening_v2.phone_inbound_wake(text, text, timestamptz) is
  '0258: takes the inbound server early for a caller a candidate record knows and no limit holds. The number is an argument '
  'only: not stored, not returned.';

-- The machines and phase this call holds; null when it holds none.
create or replace function screening_v2.phone_inbound_server_claim(p_call_uuid text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object('machine_id', s.machine_id, 'phase', s.phase)
    from screening_v2.phone_inbound_server s
   where s.claim_call_uuid = p_call_uuid and s.claim_kind = 'call';
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The worker's messages.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- p_event: loading | parked | poll | ask_sleep | registered | check_done | finishing | clock_bad.
--   {"status":"ok","phase":...,"sleep":bool,"claim":null|{"call_uuid","kind"}}
--   {"status":"unknown"}  no such machine: only the sweep adds a row, from Fly's own list, because all our
--                         worker apps share one secret and the machine id is the sender's own word
--   {"status":"stale"}    a message of an earlier process of this machine
create or replace function screening_v2.phone_inbound_server_post(
  p_machine_id text,
  p_boot_id    text,
  p_event      text,
  p_code       text,
  p_ok         boolean,
  p_now        timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
declare
  v       screening_v2.phone_inbound_server%rowtype;
  v_event text := p_event;
  v_code  text := case when p_code ~ '^[a-z0-9_]{1,40}$' then p_code end;
  v_sleep boolean := false;
begin
  if p_machine_id is null or p_boot_id is null or p_event is null or p_now is null or not isfinite(p_now)
     or p_boot_id !~ '^[0-9a-f-]{8,64}$'
     or p_event not in ('loading','parked','poll','ask_sleep','registered','check_done','finishing','clock_bad') then
    return jsonb_build_object('status', 'invalid');
  end if;
  select * into v from screening_v2.phone_inbound_server where machine_id = p_machine_id for update;
  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;
  if v.boot_id is distinct from p_boot_id and p_event not in ('loading','parked') then
    return jsonb_build_object('status', 'stale');
  end if;
  if v_event = 'clock_bad' then
    v_event := 'finishing';
    v_code := 'clock_bad';
  end if;
  -- Sent again by a process we know already (it repeats this until it is heard): it says nothing new.
  if p_event = 'loading' and v.boot_id = p_boot_id then
    return jsonb_build_object('status', 'ok', 'phase', v.phase, 'sleep', false, 'claim', null);
  end if;
  v.boot_id := p_boot_id;

  -- A claim nobody answered in time is not handed to the worker.
  if v.phase = 'claimed' and v.claimed_at <= p_now - screening_v2.phone_inbound_claim_ttl() then
    v.phase := coalesce(v.claim_prev_phase, 'suspended');
    v.phase_at := coalesce(v.claim_prev_phase_at, v.phase_at);
    if v.claim_kind = 'check' then
      v.last_check_ok := false; v.last_check_code := 'late';
    end if;
    v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
  end if;
  if v.claim_call_uuid is not null and v.claim_seen_ms is null and v_event <> 'loading' then
    v.claim_seen_ms := greatest(0, extract(epoch from p_now - v.claimed_at) * 1000)::integer;
  end if;

  case v_event
    when 'loading' then
      -- A new process: whatever the old one held is gone. idle_since keeps its first time, so the sweep sees
      -- how long a machine that starts over and over has been at it, also when it parks in between. After
      -- `registered` it starts again: the worker was on a call, and its goodbye was not heard.
      if v.claim_kind = 'check' then
        v.last_check_ok := null; v.last_check_code := 'cold_boot';
      end if;
      v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
      if v.phase = 'registered' then
        v.idle_since := p_now;
      end if;
      if v.phase <> 'loading' then
        v.phase := 'loading'; v.phase_at := p_now;
      end if;
      v.want_start := false;
    when 'parked' then
      if v.claim_call_uuid is null and v.phase <> 'parked' then
        if v.phase = 'registered' then
          v.idle_since := p_now;
        end if;
        v.phase := 'parked'; v.phase_at := p_now;
      end if;
      if v.last_check_ok is null and v.last_check_at is not null and v.last_check_code = 'cold_boot' then
        v.last_check_ok := true; v.alarm := null; v.alarm_at := null;
      end if;
      -- start_tries stays: only a sleep or a call shows that a start was worth it.
      v.want_start := false;
    when 'poll' then
      -- The row said asleep and a worker is asking: it is awake.
      if v.phase = 'suspended' then
        v.phase := 'parked'; v.phase_at := p_now;
      end if;
    when 'ask_sleep' then
      -- A worker that asks holds no call, but the machine may hold one that this row does not know.
      if v.claim_call_uuid is null and v.phase in ('loading','parked','suspending','suspended')
         and not exists (select 1 from screening_v2.phone_call_attempts a
                          where a.kind = 'inbound' and a.lease_expires_at > p_now
                            and a.state in ('admitted','ringing','answered_unclassified','human','machine')) then
        v.phase := 'suspending'; v.phase_at := p_now; v_sleep := true;
      end if;
    when 'registered' then
      if v.phase = 'claimed' and v.claim_kind = 'call' then
        v.phase := 'registered'; v.phase_at := p_now;
        v.idle_since := p_now; v.start_tries := 0;
        v.last_wake_ms := greatest(0, extract(epoch from p_now - v.claimed_at) * 1000)::integer;
      elsif v.phase <> 'registered' then
        -- Connected for a call that is gone. Once connected a process cannot sleep again, so it leaves,
        -- and nobody can take the machine in between.
        v.phase := 'finishing'; v.phase_at := p_now; v.last_leave_code := 'claim_gone';
        v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
      end if;
    when 'check_done' then
      if v.claim_kind = 'check' then
        v.phase := 'parked'; v.phase_at := p_now;
        v.last_check_ok := coalesce(p_ok, false);
        v.last_check_code := coalesce(v_code, case when p_ok then 'ok' else 'failed' end);
        if coalesce(p_ok, false) then
          v.alarm := null; v.alarm_at := null;
        else
          v.alarm := 'phone_inbound_check_failed'; v.alarm_at := p_now;
        end if;
        v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
      end if;
    when 'finishing' then
      if v.claim_kind = 'check' then
        v.last_check_ok := false; v.last_check_code := coalesce(v_code, 'left');
        v.alarm := 'phone_inbound_check_failed'; v.alarm_at := p_now;
      end if;
      v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
      if v.phase = 'registered' then
        v.idle_since := p_now;
      end if;
      if v.phase <> 'finishing' then
        v.phase := 'finishing'; v.phase_at := p_now;
      end if;
      v.last_leave_code := coalesce(v_code, 'job_done');
  end case;

  update screening_v2.phone_inbound_server s
     set boot_id = v.boot_id, phase = v.phase, phase_at = v.phase_at,
         claim_call_uuid = v.claim_call_uuid, claim_kind = v.claim_kind, claimed_at = v.claimed_at,
         claim_prev_phase    = case when v.phase = 'claimed' then v.claim_prev_phase end,
         claim_prev_phase_at = case when v.phase = 'claimed' then v.claim_prev_phase_at end,
         claim_seen_ms = v.claim_seen_ms, last_wake_ms = v.last_wake_ms, last_leave_code = v.last_leave_code,
         last_check_ok = v.last_check_ok, last_check_code = v.last_check_code,
         alarm = v.alarm, alarm_at = v.alarm_at,
         want_start = v.want_start, start_tries = v.start_tries, idle_since = v.idle_since,
         refused_since = null, refused_tries = 0,
         last_post_at = p_now, updated_at = p_now
   where s.machine_id = p_machine_id;

  return jsonb_build_object('status', 'ok', 'phase', v.phase, 'sleep', v_sleep,
    'claim', case when v.claim_call_uuid is not null
                  then jsonb_build_object('call_uuid', v.claim_call_uuid, 'kind', v.claim_kind) end);
end;
$$;

-- Fly confirmed that the machine is asleep. Only a `suspending` row without a claim takes it.
create or replace function screening_v2.phone_inbound_server_suspended(p_machine_id text, p_now timestamptz)
returns boolean
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
begin
  update screening_v2.phone_inbound_server s
     set phase = 'suspended', phase_at = p_now, start_tries = 0, updated_at = p_now
   where s.machine_id = p_machine_id and s.phase = 'suspending' and s.claim_call_uuid is null;
  return found;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The sweep.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- p_machines: Fly's own list, [{"id","state"}], read at p_fly_read_at. p_mode: 'suspend', or 'running' for
-- a server that stays awake. Answers what the API must do at Fly, [{"machine_id","action":"start"|"stop"}].
-- The row is changed first and in this one statement, so an order to stop exists only for a machine no
-- caller can take any more. A row someone else is writing is left for the next pass.
-- A start did not work. The row stays as it is: the claim runs out or is given back, and the next caller may
-- try at once. What follows is phone_inbound_server_start_again and, in the end, the sweep.
create or replace function screening_v2.phone_inbound_server_start_refused(p_machine_id text, p_status integer, p_now timestamptz)
returns boolean
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
begin
  if p_now is null or not isfinite(p_now) then
    return false;
  end if;
  -- p_now is the time of the refusal, not of this write. When the worker has been heard since, the machine is
  -- awake: the refusal is counted, and nothing is to be healed.
  update screening_v2.phone_inbound_server s
     set refused_since       = case when s.last_post_at >= p_now then s.refused_since else coalesce(s.refused_since, p_now) end,
         refused_tries       = s.refused_tries + case when s.last_post_at >= p_now then 0 else 1 end,
         last_refused_status = p_status,
         refused_times       = array(select t from unnest(s.refused_times || p_now) t
                                      where t > p_now - interval '24 hours' order by t desc limit 100),
         updated_at          = p_now
   where s.machine_id = p_machine_id;
  return found;
end;
$$;

-- May this API try the refused start again? Not once the worker has been heard, and not beside a call that
-- holds the machine by now: that call sends its own start.
create or replace function screening_v2.phone_inbound_server_start_again(p_machine_id text, p_call_uuid text, p_now timestamptz)
returns boolean
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
begin
  if p_now is null or not isfinite(p_now) then
    return false;
  end if;
  update screening_v2.phone_inbound_server s
     set last_start_at = p_now, updated_at = p_now
   where s.machine_id = p_machine_id
     and s.refused_since is not null
     and s.phase in ('suspended','claimed')
     and (s.claim_call_uuid is null or s.claim_call_uuid = p_call_uuid
          or s.claimed_at <= p_now - screening_v2.phone_inbound_claim_ttl());
  return found;
end;
$$;

create or replace function screening_v2.phone_inbound_server_sweep(
  p_machines    jsonb,
  p_mode        text,
  p_fly_read_at timestamptz,
  p_now         timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
set statement_timeout = '5000ms'
set lock_timeout = '300ms'
as $$
declare
  m         record;
  v         screening_v2.phone_inbound_server%rowtype;
  v_out     jsonb := '[]'::jsonb;
  v_act     text;
  v_asleep  boolean;
  v_new     boolean;
  v_quiet   boolean;
  v_live    boolean;
  v_left    boolean;
  v_ist     timestamp := p_now at time zone 'Asia/Kolkata';
begin
  if p_machines is null or jsonb_typeof(p_machines) <> 'array' or p_now is null or p_fly_read_at is null
     or not isfinite(p_now) or not isfinite(p_fly_read_at) then
    return v_out;
  end if;

  -- Asked for every phase, because the row can be wrong about the call: while one is on, or its recording is
  -- being uploaded, no machine is stopped and no row is dropped.
  v_live := exists (select 1 from screening_v2.phone_call_attempts a
                     where a.kind = 'inbound'
                       and (a.state in ('admitted','ringing','answered_unclassified','human','machine')
                            or a.ended_at > p_now - interval '5 minutes'));

  -- A machine Fly no longer has can never answer a claim. Fly's list can also be empty by mistake, so a claim
  -- that still counts is kept: 20 seconds before `registered`, ten minutes after.
  delete from screening_v2.phone_inbound_server s
   where not v_live
     and (s.claim_call_uuid is null
          or s.claimed_at <= p_now - case when s.phase = 'claimed' then screening_v2.phone_inbound_claim_ttl()
                                          else interval '10 minutes' end)
     and not exists (select 1 from jsonb_array_elements(p_machines) e
                      where e->>'id' = s.machine_id
                        and coalesce(e->>'state', '') not in ('destroying','destroyed'));

  delete from screening_v2.phone_inbound_pilot l where l.expires_at <= p_now;

  for m in
    select distinct on (e->>'id') e->>'id' as id, coalesce(e->>'state', '') as state
      from jsonb_array_elements(p_machines) e
     where e->>'id' ~ '^[a-z0-9]{6,32}$' and coalesce(e->>'state', '') not in ('destroying','destroyed')
     order by e->>'id'
  loop
    v_asleep := m.state in ('suspended','stopped');
    -- Asked first: an insert beside a claim that is being written would wait for it, even with "do nothing".
    v_new := not exists (select 1 from screening_v2.phone_inbound_server s where s.machine_id = m.id);
    if v_new then
      insert into screening_v2.phone_inbound_server (machine_id, phase, phase_at, updated_at)
      values (m.id, case when v_asleep then 'suspended' else 'loading' end, p_now, p_now)
      on conflict (machine_id) do nothing;
    end if;

    select * into v from screening_v2.phone_inbound_server s where s.machine_id = m.id for update skip locked;
    continue when not found;
    v_act := null;

    -- 1. A claim nobody answered.
    if v.phase = 'claimed' and v.claimed_at <= p_now - screening_v2.phone_inbound_claim_ttl() then
      if v.claim_kind = 'check' then
        v.last_check_ok := false; v.last_check_code := 'no_answer';
        v.alarm := 'phone_inbound_check_failed'; v.alarm_at := p_now;
      end if;
      v.phase := case when v_asleep then 'suspended' else coalesce(v.claim_prev_phase, 'suspended') end;
      v.phase_at := case when v_asleep then p_now else coalesce(v.claim_prev_phase_at, v.phase_at) end;
      v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
    end if;

    -- 2. Fly says asleep, the row says awake. Fly's answer is older than the row can be, so only a row
    --    nothing has touched for 30 seconds is corrected.
    v_quiet := greatest(v.phase_at, v.claimed_at, v.last_start_at, v.last_post_at)
                 <= p_fly_read_at - interval '30 seconds' or v_new;
    if v_asleep and v_quiet and v.phase in ('loading','parked','suspending','registered','finishing') then
      if m.state = 'suspended' then
        v.start_tries := 0;
      elsif v.phase = 'finishing' then
        -- The worker left and none came after it: its parent has given up. last_leave_code says why.
        v.alarm := 'phone_inbound_server_gave_up'; v.alarm_at := p_now;
      end if;
      v.phase := 'suspended'; v.phase_at := p_now;
      v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
    end if;

    -- Asleep, and Fly will not start it: four refusals, or a minute without a word after the first (the API that
    -- was to try again is gone). It is stopped, which drops its memory, and started cold. Nothing runs in a
    -- machine that is asleep, so there is no call and no recording here to wait for.
    if m.state = 'suspended' and v.phase = 'suspended' and v.claim_call_uuid is null
       and (v.last_start_at is null or v.last_start_at <= p_fly_read_at) -- else it may be waking since that list
       and (v.refused_since <= p_now - interval '60 seconds'
            or (v.refused_tries >= 4 and v.refused_since <= p_now - interval '15 seconds')) then
      v.phase := 'stopped'; v.phase_at := p_now;
      v.want_start := true; v.start_tries := 0; v.last_start_at := null;
      v.refused_since := null; v.refused_tries := 0;
      v.alarm := 'phone_inbound_start_refused'; v.alarm_at := p_now;
      v_act := 'stop';
    elsif m.state = 'suspended' and v.phase = 'stopped' and v.phase_at <= p_now - interval '60 seconds' then
      -- That stop did not work.
      v.phase_at := p_now; v_act := 'stop';
    end if;

    -- Stopped is not asleep: its memory is gone, or its process ends again and again until Fly gives up. Nobody
    -- gets it until a worker has parked again.
    if m.state = 'stopped' and v_quiet and v.phase = 'suspended' then
      v.phase := 'stopped'; v.phase_at := p_now; v.want_start := true;
    end if;

    -- 3. Left awake. The time is the row's own, never "since the wake": a long call is not a fault.
    if m.state = 'started' and v.phase <> 'claimed' then
      v_left := case v.phase
        when 'finishing' then v.phase_at <= p_now - interval '5 minutes'
        when 'parked' then case when p_mode = 'running'
                                then coalesce(v.last_post_at, v.phase_at) <= p_now - interval '10 minutes'
                                else v.phase_at <= p_now - interval '10 minutes' end
        when 'suspended' then greatest(v.phase_at, v.last_start_at, v.last_post_at) <= p_now - interval '60 seconds'
        when 'stopped' then false
        else v.phase_at <= p_now - interval '10 minutes'
      end;
      -- Awake for ten minutes with no call and no sleep, through however many processes.
      v_left := v_left or (p_mode is distinct from 'running' and v.phase in ('loading','parked','suspending','finishing')
                           and v.idle_since <= p_now - interval '10 minutes');
      if v_live then
        null;
      elsif v_left then
        v.want_start := v.restart_at is null or v.restart_at <= p_now - interval '1 hour';
        v.restarts_hour := case when v.want_start then 1 else v.restarts_hour + 1 end;
        v.restart_at := p_now;
        v.phase := 'stopped'; v.phase_at := p_now;
        v.claim_call_uuid := null; v.claim_kind := null; v.claimed_at := null;
        v.alarm := 'phone_inbound_server_awake'; v.alarm_at := p_now;
        v_act := 'stop';
      elsif v.phase = 'stopped' then
        if v.last_start_at is null or v.last_start_at < v.phase_at then
          -- The stop did not work.
          if v.phase_at <= p_now - interval '60 seconds' then
            v.phase_at := p_now; v_act := 'stop';
          end if;
        elsif v.last_start_at <= p_now - interval '10 minutes' then
          -- Started again and never heard of.
          v.want_start := false; v.phase_at := p_now; v_act := 'stop';
          v.alarm := 'phone_inbound_server_awake'; v.alarm_at := p_now;
        end if;
      end if;
    end if;

    -- 4. Fly says stopped (not suspended): its memory is gone. Start it, so that it loads and sleeps again.
    --    Each try without a sleep or a call doubles the wait, up to 15 minutes. After four of them, when the
    --    start does bring a worker, it is left for the next morning: such a start costs money and serves nobody.
    if v_act is null and m.state = 'stopped' and v.claim_call_uuid is null
       and v.phase = 'stopped' and v.want_start
       and (v.start_tries < 4 or v.last_post_at is null or v.last_post_at < v.last_start_at)
       and (v.last_start_at is null
            or v.last_start_at <= p_now - least(interval '1 minute' * power(2, least(v.start_tries, 4)), interval '15 minutes')) then
      v_act := 'start';
      v.last_start_at := p_now;
      v.start_tries := v.start_tries + 1;
      if v.start_tries >= 4 then
        v.alarm := 'phone_inbound_server_no_start'; v.alarm_at := p_now;
      end if;
    end if;

    -- 5. Once a day between 08:45 and 09:00 IST: wake it, let it answer, let it sleep. A machine the sweep
    --    had given up on gets its next chance here.
    if v_act is null and v.claim_call_uuid is null and v_ist::time >= time '08:45' and v_ist::time < time '09:00'
       and (v.last_check_at is null or (v.last_check_at at time zone 'Asia/Kolkata')::date < v_ist::date) then
      if v.phase = 'stopped' and v_asleep then
        v.last_check_at := p_now; v.last_check_ok := null; v.last_check_code := 'cold_boot';
        v.want_start := true; v.start_tries := 1; v.last_start_at := p_now; v.restart_at := null;
        v_act := 'start';
      elsif v.phase in ('parked','suspended') and m.state in ('started','suspended','stopped') then
        v.last_check_at := p_now; v.last_check_ok := null; v.last_check_code := 'asked';
        v.claim_prev_phase := v.phase; v.claim_prev_phase_at := v.phase_at;
        v.claim_call_uuid := 'check-' || m.id; v.claim_kind := 'check'; v.claimed_at := p_now;
        v.claim_seen_ms := null;
        v.phase := 'claimed'; v.phase_at := p_now; v.last_start_at := p_now;
        v_act := 'start';
      end if;
    end if;
    if v.last_check_ok is null and v.last_check_at <= p_now - interval '5 minutes' then
      v.last_check_ok := false;
      v.alarm := 'phone_inbound_check_failed'; v.alarm_at := p_now;
    end if;

    -- 6. Awake for more than 45 minutes in a row, whatever the reason: tell, never cut.
    if m.state = 'started' and p_mode is distinct from 'running'
       and v.awake_since <= p_now - interval '45 minutes'
       and v.alarm is distinct from 'phone_inbound_server_awake' then
      v.alarm := 'phone_inbound_server_awake'; v.alarm_at := p_now;
    end if;

    update screening_v2.phone_inbound_server s
       set phase = v.phase, phase_at = v.phase_at,
           claim_call_uuid = v.claim_call_uuid, claim_kind = v.claim_kind, claimed_at = v.claimed_at,
           claim_prev_phase    = case when v.phase = 'claimed' then v.claim_prev_phase end,
           claim_prev_phase_at = case when v.phase = 'claimed' then v.claim_prev_phase_at end,
           claim_seen_ms = v.claim_seen_ms,
           last_start_at = v.last_start_at, start_tries = v.start_tries, want_start = v.want_start,
           restarts_hour = v.restarts_hour, restart_at = v.restart_at,
           refused_since = v.refused_since, refused_tries = v.refused_tries,
           last_check_at = v.last_check_at, last_check_ok = v.last_check_ok, last_check_code = v.last_check_code,
           alarm = v.alarm, alarm_at = v.alarm_at, updated_at = p_now
     where s.machine_id = m.id;
    if v_act is not null then
      v_out := v_out || jsonb_build_object('machine_id', m.id, 'action', v_act);
    end if;
  end loop;
  return v_out;
end;
$$;

-- Fly refuses our key (three times in a row, counted by the API), or accepts it again.
create or replace function screening_v2.phone_inbound_server_fly_auth(p_failed boolean, p_now timestamptz)
returns void
language sql
volatile
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '300ms'
as $$
  update screening_v2.phone_inbound_server s
     set fly_auth_failed_at = case when p_failed then p_now end, updated_at = p_now
   where (s.fly_auth_failed_at is not null) is distinct from coalesce(p_failed, false);
$$;

-- For a person looking: codes, times and counts. Never a digest, a call id or a machine id.
create or replace function screening_v2.phone_inbound_server_health(p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set statement_timeout = '1000ms'
as $$
declare
  v_day     date := (p_now at time zone 'Asia/Kolkata')::date;
  v_from    timestamptz := v_day::timestamp at time zone 'Asia/Kolkata';
  v_servers jsonb;
  v_pilot   jsonb;
  v_away    integer;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'phase', s.phase,
           'phase_seconds', greatest(0, extract(epoch from p_now - s.phase_at))::integer,
           'claimed', s.claim_call_uuid is not null,
           'last_wake_ms', s.last_wake_ms,
           'last_wake_seen_ms', s.claim_seen_ms,
           'last_leave_code', s.last_leave_code,
           'last_check_at', s.last_check_at,
           'last_check_ok', s.last_check_ok,
           'last_check_code', s.last_check_code,
           'awake_seconds_today',
             case when s.awake_day = v_day then s.awake_seconds else 0 end
             + case when s.awake_since is not null
                    then greatest(0, extract(epoch from p_now - greatest(s.awake_since, v_from)))::integer else 0 end,
           'longest_not_claimable_seconds_today',
             greatest(case when s.unclaimable_day = v_day then s.unclaimable_max_seconds else 0 end,
                      case when s.unclaimable_since is not null
                           then screening_v2.phone_inbound_calling_seconds(s.unclaimable_since, p_now) else 0 end),
           'restarts_hour', case when s.restart_at > p_now - interval '1 hour' then s.restarts_hour else 0 end,
           'last_start_refused_at', (select max(t) from unnest(s.refused_times) t),
           'last_start_refused_status', s.last_refused_status,
           'starts_refused_24h', (select count(*) from unnest(s.refused_times) t where t > p_now - interval '24 hours'),
           'alarm', s.alarm,
           'alarm_at', s.alarm_at,
           'fly_auth_failed_at', s.fly_auth_failed_at) order by s.machine_id), '[]'::jsonb)
    into v_servers
    from screening_v2.phone_inbound_server s;
  select jsonb_build_object('rows', count(*), 'nearest_end', min(p.expires_at)) into v_pilot
    from screening_v2.phone_inbound_pilot p where p.expires_at > p_now;
  select count(*) into v_away from screening_v2.phone_inbound_calls i
   where i.created_at >= v_from and i.created_at <= p_now and i.bot_fallback = 'server';
  return jsonb_build_object('servers', v_servers, 'pilot', v_pilot, 'turned_away_today', v_away);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. The pilot list.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- {"added":bool,"rows":n,"reason":null|"full"|"no_candidate"|"no_number"}. The digest is the one the API makes
-- of a caller's number: sha256_hex of `+91` and ten digits. Adding a listed number again renews its end.
create or replace function screening_v2.phone_inbound_pilot_add(p_candidate_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_number text;
  v_sha    text;
  v_rows   integer;
begin
  -- One at a time, so that two adds cannot pass the limit together.
  lock table screening_v2.phone_inbound_pilot in share row exclusive mode;
  delete from screening_v2.phone_inbound_pilot where expires_at <= p_now;
  select count(*) into v_rows from screening_v2.phone_inbound_pilot;
  select c.phone_e164 into v_number from screening_v2.candidates c where c.id = p_candidate_id;
  if not found then
    return jsonb_build_object('added', false, 'rows', v_rows, 'reason', 'no_candidate');
  end if;
  if v_number is null or v_number !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('added', false, 'rows', v_rows, 'reason', 'no_number');
  end if;
  v_sha := screening_v2.sha256_hex(v_number);
  if v_rows >= 5 and not exists (select 1 from screening_v2.phone_inbound_pilot where caller_sha256 = v_sha) then
    return jsonb_build_object('added', false, 'rows', v_rows, 'reason', 'full');
  end if;
  insert into screening_v2.phone_inbound_pilot (caller_sha256, added_at, expires_at)
  values (v_sha, p_now, p_now + interval '14 days')
  on conflict (caller_sha256) do update set added_at = excluded.added_at, expires_at = excluded.expires_at;
  select count(*) into v_rows from screening_v2.phone_inbound_pilot;
  return jsonb_build_object('added', true, 'rows', v_rows, 'reason', null);
end;
$$;

-- Empties the list and answers how many rows went.
create or replace function screening_v2.phone_inbound_pilot_clear()
returns integer
language sql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- The production connections refuse a DELETE without a WHERE.
  with gone as (delete from screening_v2.phone_inbound_pilot where caller_sha256 is not null returning 1)
  select count(*)::integer from gone;
$$;

create or replace function screening_v2.phone_inbound_pilot_digests(p_now timestamptz)
returns text[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
set statement_timeout = '1000ms'
as $$
  select coalesce(array_agg(p.caller_sha256 order by p.added_at, p.caller_sha256), '{}')
    from screening_v2.phone_inbound_pilot p where p.expires_at > p_now;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. Grants.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.phone_inbound_claim_ttl() from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_suspend_ttl() from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_calling_seconds(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_clocks() from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_take(text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_release(text) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_wake(text, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_claim(text) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_post(text, text, text, text, boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_suspended(text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_start_refused(text, integer, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_start_again(text, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_sweep(jsonb, text, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_fly_auth(boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_server_health(timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_pilot_add(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_pilot_clear() from public, anon, authenticated;
revoke all on function screening_v2.phone_inbound_pilot_digests(timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_inbound_server_take(text, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_release(text) to service_role;
grant execute on function screening_v2.phone_inbound_wake(text, text, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_claim(text) to service_role;
grant execute on function screening_v2.phone_inbound_server_post(text, text, text, text, boolean, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_suspended(text, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_start_refused(text, integer, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_start_again(text, text, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_sweep(jsonb, text, timestamptz, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_fly_auth(boolean, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_server_health(timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_pilot_add(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_inbound_pilot_clear() to service_role;
grant execute on function screening_v2.phone_inbound_pilot_digests(timestamptz) to service_role;

notify pgrst, 'reload schema';
