-- =====================================================================
-- 0250 phone caller lines, dial stamp, dial-rule knobs, call-back log (M064 stage 1)
--
-- WHY (owner, 2026-12-25). Every Christy call left from one Plivo number, which is now marked as spam.
-- The owner chose: two active caller numbers, each candidate always sees the same one, rotated monthly
-- (or sooner when a manual check shows a number red); a retired number keeps answering call-backs until
-- its paid month ends. A call-back hears a recorded message (press 1 = the normal dialler calls back,
-- press 9 = stop calls). Stop dialling a person after 2 rejections (answers and hangs up within 10 s,
-- or declines within 15 s of ringing). Spread next-day re-dials over the day instead of 09:00.
--
-- WHAT THIS FILE ADDS (the schema the later M064 migrations 0251-0253 and the API code build on):
--   §1 phone_caller_lines: our own caller numbers, held only as a SHA-256 digest of the +91 form (the
--      form phone_suppressions uses) and a 4-digit display label. State active -> retired -> released;
--      rows are never deleted. Only ACTIVE rows need distinct LiveKit trunks.
--   §2 phone_call_attempts: caller_line_id (which line dialled), dial_started_at (the dial stamp: when
--      the originate was about to be sent), requested_by (callback / wa_tap: the candidate asked for
--      this dial), rejection (declined / early_hangup, written by 0252). Two CHECKs, one partial index.
--   §3 phone_dial_rules: one row of knobs (retry slot switch, rejection limit 0 or 2, the two rejection
--      thresholds in LEDGER seconds) and their read functions, plus the call-back ttl constant.
--   §4 phone_inbound_calls: one row per call-back to our numbers (functions arrive in 0253); the caller is
--      kept only as a digest when matched, plus caller_valid, a flag saying the caller number parsed.
--   §5 list_phone_caller_lines (the API's pool read) and stamp_phone_attempt_dial (the dial stamp).
-- No column anywhere in this file can hold a phone number.
--
-- INERT AS SHIPPED. Nothing in this file writes a candidate, engagement or attempt row at apply time.
-- The knobs ship off (retry_slot_on false, reject_limit 0), phone_caller_lines ships empty (the API's
-- pool is off until PHONE_CALLER_POOL=on and rows exist) and stamp_phone_attempt_dial has no caller
-- until PHONE_DIAL_STAMP=on. Re-declares no existing function.
--
-- DEPLOY. Additive only: new tables, nullable columns with no default (metadata only), CHECKs added NOT
-- VALID then validated, one partial index. The ALTERs on phone_call_attempts take a brief ACCESS
-- EXCLUSIVE lock (column add, constraint validation scan, index build: milliseconds at today's row
-- count) and give up after the 10 s lock_timeout below instead of queueing dial writes behind them; on
-- a timeout the whole file fails and can simply be run again. Every function sets search_path only (no
-- other SET clause, no owner change, no extension): nothing needs more than the migration role, which
-- is not a superuser. Idempotent: every statement can run twice.
--
-- PRIVILEGES. RLS on, no policy, for the three new tables. 0001's default privileges would hand
-- service_role ALL (TRUNCATE and DELETE included) on a new table, so each table is revoked from
-- service_role as well and granted exactly the privileges listed. No API role may ever read or write
-- them as anon or authenticated. Every function: service_role only.
--
-- ROLLBACK. Leave the env switches off and the knobs at their defaults: the tables and columns are
-- read by nothing. A later forward migration may drop them.
-- =====================================================================

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. phone_caller_lines: our own caller numbers (digest and label only).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_caller_lines (
  id               uuid primary key default gen_random_uuid(),
  label            text not null,                 -- last 4 digits, display only, NOT unique
  number_sha256    text not null,                 -- sha256_hex('+91XXXXXXXXXX'), the form phone_suppressions uses
  livekit_trunk_id text not null,
  state            text not null default 'active',
  rented_on        date not null,
  renews_on        date null,
  retired_at       timestamptz null,
  released_at      timestamptz null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint uq_phone_caller_lines_number unique (number_sha256),
  constraint chk_phone_caller_lines_label check (label ~ '^[0-9]{4}$'),
  constraint chk_phone_caller_lines_sha check (number_sha256 ~ '^[a-f0-9]{64}$'),
  constraint chk_phone_caller_lines_trunk check (livekit_trunk_id ~ '^[A-Za-z0-9_]{1,128}$'),
  constraint chk_phone_caller_lines_state check (
    case state
      when 'active'   then retired_at is null and released_at is null
      when 'retired'  then retired_at is not null and released_at is null
      when 'released' then retired_at is not null and released_at is not null
      else false end)
);

-- Only ACTIVE rows need distinct trunks: a retired row may share the trunk id of the active row
-- that replaced it.
create unique index if not exists uq_phone_caller_lines_active_trunk
  on screening_v2.phone_caller_lines (livekit_trunk_id) where state = 'active';

alter table screening_v2.phone_caller_lines enable row level security;
revoke all on table screening_v2.phone_caller_lines from public, anon, authenticated, service_role;
grant select, insert, update on table screening_v2.phone_caller_lines to service_role;

comment on table screening_v2.phone_caller_lines is
  '0250 (M064): our own outbound caller numbers. A number is held only as number_sha256 '
  '(sha256_hex of the +91 form, as phone_suppressions) and a 4-digit display label; no column can hold '
  'a phone number. state active -> retired -> released; rows are never deleted. Only active rows need '
  'distinct LiveKit trunks (uq_phone_caller_lines_active_trunk). Changed by an operator with SQL at '
  'rotation time. Read by list_phone_caller_lines and the call-back line (0253).';
comment on column screening_v2.phone_caller_lines.label is
  'Last 4 digits of the number, for display and reports only. Not unique.';
comment on column screening_v2.phone_caller_lines.number_sha256 is
  'sha256_hex of the number in +91XXXXXXXXXX form (the form phone_suppressions uses). Unique.';
comment on column screening_v2.phone_caller_lines.livekit_trunk_id is
  'The LiveKit outbound SIP trunk that presents this number. Unique among active rows only.';
comment on column screening_v2.phone_caller_lines.state is
  'active (dialled from and answers call-backs), retired (answers call-backs until its paid month '
  'ends, never dialled from), released (given back to the carrier).';
comment on column screening_v2.phone_caller_lines.renews_on is
  'The carrier billing date of the number; rotation happens before it.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. phone_call_attempts: caller line, dial stamp, who asked for the dial, rejection.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.phone_call_attempts
  add column if not exists caller_line_id  uuid null references screening_v2.phone_caller_lines(id),
  add column if not exists dial_started_at timestamptz null,
  add column if not exists requested_by    text null,
  add column if not exists rejection       text null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'chk_phone_attempts_requested_by'
                    and conrelid = 'screening_v2.phone_call_attempts'::regclass) then
    alter table screening_v2.phone_call_attempts
      add constraint chk_phone_attempts_requested_by
        check (requested_by is null or requested_by in ('callback','wa_tap')) not valid;
  end if;
end $$;
alter table screening_v2.phone_call_attempts validate constraint chk_phone_attempts_requested_by;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'chk_phone_attempts_rejection'
                    and conrelid = 'screening_v2.phone_call_attempts'::regclass) then
    alter table screening_v2.phone_call_attempts
      add constraint chk_phone_attempts_rejection
        check (rejection is null or rejection in ('declined','early_hangup')) not valid;
  end if;
end $$;
alter table screening_v2.phone_call_attempts validate constraint chk_phone_attempts_rejection;

create index if not exists idx_phone_attempts_rejection
  on screening_v2.phone_call_attempts (engagement_id) where rejection is not null;

comment on column screening_v2.phone_call_attempts.caller_line_id is
  '0250 (M064): the phone_caller_lines row this attempt was dialled from; null when no pool line was '
  'used (bounce route, pool off, or the line was not active at stamp time). Written once by '
  'stamp_phone_attempt_dial.';
comment on column screening_v2.phone_call_attempts.dial_started_at is
  '0250 (M064): the dial stamp, the API clock just before the originate was sent (p_now of '
  'stamp_phone_attempt_dial). Written once. The rejection rule (0252) times declines and early '
  'hang-ups from it; an attempt with no stamp is never counted as a rejection.';
comment on column screening_v2.phone_call_attempts.requested_by is
  '0250 (M064): callback = an honoured call-back press-1 stamp on this cycle within '
  'phone_callback_ttl_minutes() before the attempt, with no counted attempt in between; wa_tap = the '
  'same for a WhatsApp "Call me now" tap; null otherwise. Computed at stamp time.';
comment on column screening_v2.phone_call_attempts.rejection is
  '0250 (M064): declined (refused while ringing) or early_hangup (answered and hung up within the '
  'threshold); null otherwise. Written by apply_phone_event (0252) when phone_dial_rules.reject_limit > 0.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. phone_dial_rules: one row of knobs, and their reads.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_dial_rules (
  id                  boolean primary key default true,
  retry_slot_on       boolean not null default false,
  reject_limit        integer not null default 0,
  reject_ring_seconds integer not null default 18,
  reject_talk_seconds integer not null default 13,
  updated_at          timestamptz not null default now(),
  constraint chk_phone_dial_rules_one   check (id),
  constraint chk_phone_dial_rules_limit check (reject_limit in (0, 2)),
  constraint chk_phone_dial_rules_ring  check (reject_ring_seconds between 1 and 60),
  constraint chk_phone_dial_rules_talk  check (reject_talk_seconds between 1 and 60)
);

insert into screening_v2.phone_dial_rules (id) values (true) on conflict (id) do nothing;

alter table screening_v2.phone_dial_rules enable row level security;
revoke all on table screening_v2.phone_dial_rules from public, anon, authenticated, service_role;
grant select, update on table screening_v2.phone_dial_rules to service_role;

comment on table screening_v2.phone_dial_rules is
  '0250 (M064): the dialler''s rule knobs, one row (id = true). Switched by an operator with one '
  'update (every change is written to the run log with time, old and new value). Ships off: '
  'retry_slot_on false, reject_limit 0.';
comment on column screening_v2.phone_dial_rules.retry_slot_on is
  'true = next-day re-dials wait for their spread slot (0251); false = list_phone_due as before.';
comment on column screening_v2.phone_dial_rules.reject_limit is
  '0 = the rejection rule is off; 2 = the owner''s rule: stop dialling a person after two rejections '
  'in a cycle. No other value is accepted.';
comment on column screening_v2.phone_dial_rules.reject_ring_seconds is
  'LEDGER seconds (API-clock receipt of the decline minus the dial stamp), NOT phone-network seconds. '
  'Default 18 ledger s = about 15 s of ringing on the network. Recalibrated from data; do not '
  '"correct" it to 15.';
comment on column screening_v2.phone_dial_rules.reject_talk_seconds is
  'LEDGER seconds (API-clock receipt of the hang-up minus receipt of the answer), NOT phone-network '
  'seconds: the ledger reads short calls about 3 s longer than the carrier. Default 13 ledger s = the '
  'owner''s 10 s of talk. Recalibrated from data; do not "correct" it to 10.';

create or replace function screening_v2.phone_retry_slot_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select retry_slot_on from screening_v2.phone_dial_rules where id), false)
$$;

create or replace function screening_v2.phone_max_rejections_per_cycle()
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select reject_limit from screening_v2.phone_dial_rules where id), 0)
$$;

create or replace function screening_v2.phone_reject_ring_seconds()
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select reject_ring_seconds from screening_v2.phone_dial_rules where id), 18)
$$;

create or replace function screening_v2.phone_reject_talk_seconds()
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select reject_talk_seconds from screening_v2.phone_dial_rules where id), 13)
$$;

-- A call-back press-1 stamp is honoured this long (as whatsapp_tap_ttl_minutes).
create or replace function screening_v2.phone_callback_ttl_minutes()
returns integer
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$ select 10 $$;

comment on function screening_v2.phone_retry_slot_on() is
  '0250 (M064): phone_dial_rules.retry_slot_on; false when the row is missing.';
comment on function screening_v2.phone_max_rejections_per_cycle() is
  '0250 (M064): phone_dial_rules.reject_limit (0 = rule off, 2 = owner''s rule); 0 when the row is missing.';
comment on function screening_v2.phone_reject_ring_seconds() is
  '0250 (M064): phone_dial_rules.reject_ring_seconds in LEDGER seconds; 18 when the row is missing.';
comment on function screening_v2.phone_reject_talk_seconds() is
  '0250 (M064): phone_dial_rules.reject_talk_seconds in LEDGER seconds; 13 when the row is missing.';
comment on function screening_v2.phone_callback_ttl_minutes() is
  '0250 (M064): minutes a call-back press-1 stamp is honoured (10).';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. phone_inbound_calls: one row per call-back to our numbers (functions in 0253).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_inbound_calls (
  id                     uuid primary key default gen_random_uuid(),
  plivo_call_uuid        text not null,
  caller_line_id         uuid null references screening_v2.phone_caller_lines(id),
  greeting               text not null,
  caller_sha256          text null,     -- ONLY when matched at /answer; cleared after 30 days
  caller_valid           boolean not null default false,   -- true when the caller number parsed at /answer; a flag, not an identifier
  matched_candidate_id   uuid null,     -- no FK: candidates can be erased
  matched_engagement_id  uuid null,     -- no FK (as 0230's thread columns)
  step                   text not null default 'greeted',
  key_pressed            text null,
  outcome                text null,
  callback_at            timestamptz null,
  callback_engagement_id uuid null,     -- no FK
  identifiers_cleared_at timestamptz null,
  ended_at               timestamptz null,
  bill_seconds           integer null,
  created_at             timestamptz not null,
  updated_at             timestamptz not null,
  constraint uq_phone_inbound_calls_uuid unique (plivo_call_uuid),
  constraint chk_phone_inbound_uuid check (plivo_call_uuid ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint chk_phone_inbound_greeting check (greeting in ('open','closed','limited')),
  constraint chk_phone_inbound_step check (step in ('greeted','confirm_9','done')),
  constraint chk_phone_inbound_key check (key_pressed is null or key_pressed in ('1','9','other')),
  constraint chk_phone_inbound_sha check (caller_sha256 is null or caller_sha256 ~ '^[a-f0-9]{64}$'),
  constraint chk_phone_inbound_match check (caller_sha256 is null or matched_engagement_id is not null),
  constraint chk_phone_inbound_outcome check (outcome is null or outcome in (
    'stamped','again','in_call','closed','booked','soon','out_of_hours','tomorrow',
    'unmatched','opted_out','opt_out_no_candidate','opt_out_failed','opt_out_cancelled',
    'no_key','rate_limited')),
  constraint chk_phone_inbound_stamp check ((callback_at is null) = (callback_engagement_id is null)),
  constraint chk_phone_inbound_bill check (bill_seconds is null or bill_seconds between 0 and 86400)
);

create index if not exists idx_phone_inbound_created on screening_v2.phone_inbound_calls (created_at);
create index if not exists idx_phone_inbound_caller on screening_v2.phone_inbound_calls (caller_sha256, created_at)
  where caller_sha256 is not null;
create index if not exists idx_phone_inbound_stamp on screening_v2.phone_inbound_calls (callback_engagement_id, callback_at)
  where outcome = 'stamped';

alter table screening_v2.phone_inbound_calls enable row level security;
revoke all on table screening_v2.phone_inbound_calls from public, anon, authenticated, service_role;
grant select, insert, update on table screening_v2.phone_inbound_calls to service_role;

comment on table screening_v2.phone_inbound_calls is
  '0250 (M064): one row per call-back to our caller numbers (the recorded message, press 1 / press 9). '
  'No phone-shaped column: the caller is kept only as caller_sha256, and only when matched to a '
  'candidate at /answer; retention (0253) clears caller_sha256 and matched_candidate_id after 30 days. '
  'matched_* and callback_engagement_id carry no foreign key (candidates can be erased); after an '
  'erasure they may point at nothing, which no reader joins. Written only by 0253''s functions.';
comment on column screening_v2.phone_inbound_calls.plivo_call_uuid is
  'The carrier''s CallUUID of the inbound call (lower-case uuid text). Unique: a replayed /answer re-reads.';
comment on column screening_v2.phone_inbound_calls.caller_line_id is
  'The phone_caller_lines row that was called (active or retired), when the called number matched one.';
comment on column screening_v2.phone_inbound_calls.caller_sha256 is
  'sha256_hex of the caller''s +91 number, ONLY when matched to a candidate at /answer; cleared after 30 days.';
comment on column screening_v2.phone_inbound_calls.caller_valid is
  'Set by the call-back line''s answer step (0253): true when the carrier''s From parsed as a number, '
  'false when it was missing or unparsable. A flag, never an identifier: no part of the number is kept here.';
comment on column screening_v2.phone_inbound_calls.callback_at is
  'When press 1 stamped the matched cycle for a call-back (outcome stamped); with callback_engagement_id.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The pool read and the dial stamp.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.list_phone_caller_lines()
returns table (id uuid, livekit_trunk_id text, number_sha256 text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select l.id, l.livekit_trunk_id, l.number_sha256
    from screening_v2.phone_caller_lines l
   where l.state = 'active'
   order by l.id
$$;

-- The dial stamp. Answers 'stamped' | 'fenced' | 'invalid'; never raises for a normal miss; never
-- reads the clock (p_now is the API clock). Writes only while the caller still holds the attempt's
-- lease (token match, lease not expired at p_now), the attempt is admitted or ringing and was never
-- stamped. caller_line_id is the given line only when it is ACTIVE (null for a retired or unknown
-- line, and for the bounce route's null). requested_by records whether the candidate asked for this
-- dial: an honoured call-back press-1 stamp, else an honoured WhatsApp tap, on this cycle within the
-- ttl before the attempt was created, with no counted attempt (anything but an infra deferral) on the
-- cycle since that stamp.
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
         and t.tap_at > v_created - make_interval(mins => screening_v2.whatsapp_tap_ttl_minutes())
         and not exists (select 1 from screening_v2.phone_call_attempts x
                          where x.engagement_id = v_eng_id
                            and x.id <> p_attempt_id
                            and x.created_at >= t.tap_at
                            and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')))
      then 'wa_tap'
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

comment on function screening_v2.list_phone_caller_lines() is
  '0250 (M064): the ACTIVE caller lines (id, livekit_trunk_id, number_sha256) ordered by id. The API''s '
  'caller-line pool reads it (cached) and picks one line per candidate digest. service_role only.';
comment on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) is
  '0250 (M064): the dial stamp. Sets dial_started_at = p_now, caller_line_id (the line when active, '
  'else null) and requested_by (callback / wa_tap / null) on an admitted or ringing, never-stamped '
  'attempt whose lease token matches and has not expired at p_now. Answers stamped | fenced | invalid; '
  'never raises for a normal miss; never reads the clock. service_role only.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Function privileges: service_role only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.phone_retry_slot_on() from public, anon, authenticated;
revoke all on function screening_v2.phone_max_rejections_per_cycle() from public, anon, authenticated;
revoke all on function screening_v2.phone_reject_ring_seconds() from public, anon, authenticated;
revoke all on function screening_v2.phone_reject_talk_seconds() from public, anon, authenticated;
revoke all on function screening_v2.phone_callback_ttl_minutes() from public, anon, authenticated;
revoke all on function screening_v2.list_phone_caller_lines() from public, anon, authenticated;
revoke all on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_retry_slot_on() to service_role;
grant execute on function screening_v2.phone_max_rejections_per_cycle() to service_role;
grant execute on function screening_v2.phone_reject_ring_seconds() to service_role;
grant execute on function screening_v2.phone_reject_talk_seconds() to service_role;
grant execute on function screening_v2.phone_callback_ttl_minutes() to service_role;
grant execute on function screening_v2.list_phone_caller_lines() to service_role;
grant execute on function screening_v2.stamp_phone_attempt_dial(uuid, uuid, uuid, timestamptz) to service_role;

notify pgrst, 'reload schema';
