-- 0216_whatsapp.sql
--
-- WHATSAPP BEFORE CHRISTY'S CALLS (M050, owner 2026-12-16): "for warm calling (hello christy) just
-- drop a message with proper information and then start dialling. for the cold calling we will ask
-- whether they are interested or not to go further and then we will only call candidates who said
-- interested or yes." HIKU sends through Meta's WhatsApp Cloud API from its own number; the number
-- and every Meta value are empty settings until the owner adds them. Everything here ships OFF.
--
-- WHAT IT ADDS (nothing here writes a candidate, phone or Ashby row at apply time):
--   §1 tables, screening_v2, RLS on, service_role only, no foreign key onto a phone or Ashby table:
--      whatsapp_control (one row, every switch off), whatsapp_control_events (audit, codes only),
--      whatsapp_threads (one per application link; a digest of the number, never the number),
--      whatsapp_messages (the outbox and its statuses; a digest of Meta's message id, never the id),
--      whatsapp_inbound_receipts (a digest of Meta's message id and a class code; no text, no number),
--      whatsapp_chat_messages (the only place message text lives: the candidate's typed words, the
--      labels of the buttons they tapped and the chat replies, ruling W14), whatsapp_chat_usage.
--   §2 constants (W17): 10 minutes, 48 hours, 90 days, written once each.
--   §3 phone_whatsapp_gate(engagement, kind, now): may this cycle be dialled under the WhatsApp rule.
--      ok | wa_not_asked | wa_sending | wa_awaiting_yes | wa_no_reply | wa_undeliverable |
--      wa_declined | wa_confirm | wa_deferred | wa_unsent | wa_wait.
--   §4 three phone functions, each its NEWEST declaration byte for byte plus hunks marked
--      `-- ▼ 0216 <tag>` / `-- ▲ 0216 <tag>` (whatsapp-migration.test.ts strips them back):
--        phone_route_admit (0208): a gated cycle is refused as mapping_not_enabled with the gate code
--          as mapping_status, and an eligible row is parked like 0208 parks a lane refusal (W4, W24);
--        phone_due_row_dialable (0208): a gated row is not dialable now;
--        phone_due_sibling_blocked (0186): a sibling held ONLY by the WhatsApp gate does not block
--          (W5, W23); every other sibling blocks exactly as before.
--   §5 the sender: whatsapp_plan, whatsapp_claim, whatsapp_settle, whatsapp_heartbeat.
--   §6 the inbound side: whatsapp_record_inbound (buttons, STOP and the code lists, applied in the
--      webhook's own transaction), whatsapp_apply_statuses, whatsapp_close_cycle.
--   §7 the chat (behind WHATSAPP_CHAT_ENABLED in the API): whatsapp_chat_claim, whatsapp_chat_settle.
--   §8 whatsapp_reconcile (every 60 s), the switches (set_whatsapp_switch, whatsapp_overview), the
--      read for the HIKU candidate page (whatsapp_candidate_view), the Ashby facts helper
--      (whatsapp_phone_facts, used by 0217), erasure (a trigger on ashby_erased_application_links).
--
-- NEVER ON = TODAY. The gate's second statement reads the control row by primary key; while no lane
-- and no test mode was ever switched on it answers ok, so admission, the due reads, the sibling block,
-- the Call now read and press, and the probe give exactly today's answers (whatsapp_gate_assert.sql
-- P*, against the hunk-stripped originals re-created from the live source).
--
-- THE COLD RULE (W1). A New Lead (cold) cycle is dialled, for any kind but `reconnect`, only when the
-- application's answer is yes, or the cycle already has a dial that reached the phone, or cold
-- WhatsApp is not in force for the link: cold never switched on AND no thread AND no 0208 cold test
-- pass on the link while the WhatsApp test mode was ever on. A question once sent keeps its rule
-- after any switch-off: "I'll only call if you tap Yes" is a promise. On both lanes a deferral the
-- candidate asked for ("tomorrow") holds every kind but reconnect until it passes, a Yes and Call now
-- included.
-- THE WARM RULE (W2, W6). Hello Christy is never held because a message could not go: no notice,
-- failed, skipped, unknown, sender unhealthy for 10 minutes, switch off, paused, a dial already in the
-- cycle, an honoured Call now stamp: all ok. Held only while a notice is queued or sending, for 10
-- minutes after Meta accepted it, while a deferral the candidate asked for runs, or while a STOP
-- confirmation the code asked for (a STOP phrase inside a longer message) waits (48 hours, then the
-- application is closed); a STOP the chat model proposed only sends the two buttons and holds nothing. The sender writes a `skipped` notice
-- with a code for every warm row it decides not to message. One notice per cycle: retries and later
-- days of the same cycle are dialled without a new one.
--
-- DEPLOY: function re-declarations take short catalog locks; new tables only. Forward-only,
-- re-runnable. ROLLBACK: every switch off: warm calls go as today. The cold rule stays in force for
-- every cold link (the cold promise) until the operator ends it with the audited `cold_rule` reset
-- (CLI `switch --switch cold_rule --on no`, allowed only while cold and the test mode are off); after
-- it, links with no thread are dialled as today and links with a thread keep their answers. Additive only (new tables,
-- new functions, three re-declared bodies), so scripts/migrate-rollback.test.mjs accepts it. To take
-- it out entirely, a forward migration re-declares phone_route_admit and phone_due_row_dialable from
-- 0208 and phone_due_sibling_blocked from 0186 (each is this file's body with its 0216 hunks
-- stripped, which whatsapp-migration.test.ts pins) and drops the whatsapp_* objects.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Tables.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.whatsapp_control (
  control_key        text primary key,
  warm_on            boolean not null default false,
  cold_on            boolean not null default false,
  tests_on           boolean not null default false,
  warm_first_on_at   timestamptz null,
  cold_first_on_at   timestamptz null,
  tests_first_on_at  timestamptz null,
  ever_on_at         timestamptz null,
  paused_at          timestamptz null,
  pause_reason       text null,
  sender_ok_at       timestamptz null,
  warm_held_at       timestamptz null,
  version            integer not null default 1,
  updated_at         timestamptz not null default now(),
  updated_by         uuid null,
  constraint chk_whatsapp_control_key check (control_key = 'default'),
  constraint chk_whatsapp_control_pause check (
    (paused_at is null) = (pause_reason is null)
    and (pause_reason is null or pause_reason ~ '^[a-z0-9_]{1,48}$')),
  constraint chk_whatsapp_control_version check (version >= 1)
);

insert into screening_v2.whatsapp_control (control_key) values ('default')
  on conflict (control_key) do nothing;

create table if not exists screening_v2.whatsapp_control_events (
  id          uuid primary key default gen_random_uuid(),
  at          timestamptz not null,
  actor_id    uuid null,
  switch_name text not null,
  turned_on   boolean not null,
  version     integer not null,
  constraint chk_whatsapp_control_events_switch check (switch_name in ('warm', 'cold', 'tests', 'pause', 'cold_rule'))
);

create table if not exists screening_v2.whatsapp_threads (
  id                  uuid primary key default gen_random_uuid(),
  application_link_id uuid not null,
  candidate_id        uuid not null,
  lane                text not null,
  recipient_sha256    text not null,
  answer              text null,
  answer_at           timestamptz null,
  answer_source       text null,
  question_sent_at    timestamptz null,
  closed_reason       text null,
  closed_at           timestamptz null,
  not_asked_at        timestamptz null,
  late_yes_at         timestamptz null,
  deferred_until      timestamptz null,
  deferral_cycle      integer null,
  deferrals           integer not null default 0,
  needs_team          boolean not null default false,
  pending_confirm     text null,
  pending_confirm_at  timestamptz null,
  opted_out_at        timestamptz null,
  last_inbound_at     timestamptz null,
  last_outbound_at    timestamptz null,
  media_reply_day     date null,
  chat_pending_at     timestamptz null,
  chat_lease_until    timestamptz null,
  chat_day            date null,
  chat_turns_day      integer not null default 0,
  chat_cycle          integer null,
  chat_turns_cycle    integer not null default 0,
  chat_limited_day    date null,
  last_activity_at    timestamptz not null,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  constraint uq_whatsapp_threads_link unique (application_link_id),
  constraint chk_whatsapp_threads_lane check (lane in ('warm', 'cold')),
  constraint chk_whatsapp_threads_recipient check (recipient_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_whatsapp_threads_answer check (
    (answer is null and answer_at is null and answer_source is null)
    or (answer in ('yes', 'no') and answer_at is not null
        and answer_source in ('button', 'text', 'confirm'))),
  constraint chk_whatsapp_threads_closed check (
    (closed_reason is null) = (closed_at is null)
    and (closed_reason is null or closed_reason in (
      'whatsapp_not_interested', 'whatsapp_no_reply', 'whatsapp_undeliverable', 'whatsapp_opt_out'))),
  constraint chk_whatsapp_threads_confirm check (
    (pending_confirm is null) = (pending_confirm_at is null)
    and (pending_confirm is null or pending_confirm in ('yes', 'no', 'stop', 'tomorrow'))),
  constraint chk_whatsapp_threads_deferral check (
    deferrals between 0 and 2 and (deferred_until is null or deferral_cycle is not null)),
  constraint chk_whatsapp_threads_chat check (chat_turns_day >= 0 and chat_turns_cycle >= 0)
);

create index if not exists idx_whatsapp_threads_recipient
  on screening_v2.whatsapp_threads (recipient_sha256);
create index if not exists idx_whatsapp_threads_candidate
  on screening_v2.whatsapp_threads (candidate_id);
create index if not exists idx_whatsapp_threads_chat_pending
  on screening_v2.whatsapp_threads (chat_pending_at) where chat_pending_at is not null;
create index if not exists idx_whatsapp_threads_activity
  on screening_v2.whatsapp_threads (last_activity_at);

create table if not exists screening_v2.whatsapp_messages (
  id               uuid primary key default gen_random_uuid(),
  thread_id        uuid not null references screening_v2.whatsapp_threads(id) on delete cascade,
  engagement_id    uuid null,
  cycle_number     integer null,
  purpose          text not null,
  reply_code       text null,
  chat_message_id  uuid null,
  status           text not null,
  failure_code     text null,
  provider_sha256  text null,
  recipient_sha256 text not null,
  ist_date         date not null,
  attempts         integer not null default 0,
  next_attempt_at  timestamptz null,
  claimed_at       timestamptz null,
  created_at       timestamptz not null,
  sent_at          timestamptz null,
  status_at        timestamptz not null,
  constraint chk_whatsapp_messages_purpose check (purpose in ('warm_notice', 'cold_question', 'reply')),
  constraint chk_whatsapp_messages_status check (status in (
    'queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'unknown')),
  constraint chk_whatsapp_messages_first check (
    purpose = 'reply' or (engagement_id is not null and cycle_number is not null and reply_code is null)),
  constraint chk_whatsapp_messages_reply check (
    purpose <> 'reply' or (reply_code is not null and reply_code ~ '^[a-z0-9_]{1,40}$')),
  constraint chk_whatsapp_messages_failure check (failure_code is null or failure_code ~ '^[a-z0-9_]{1,48}$'),
  constraint chk_whatsapp_messages_provider check (provider_sha256 is null or provider_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_whatsapp_messages_recipient check (recipient_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_whatsapp_messages_attempts check (attempts between 0 and 10)
);

-- One warm notice row (sent or skipped) per cycle per IST day.
create unique index if not exists uq_whatsapp_messages_warm_day
  on screening_v2.whatsapp_messages (engagement_id, ist_date) where purpose = 'warm_notice';
-- One live cold question per application (a failed one may be asked again).
create unique index if not exists uq_whatsapp_messages_cold_live
  on screening_v2.whatsapp_messages (thread_id) where purpose = 'cold_question' and status not in ('failed', 'unknown');
-- AT MOST ONE FIRST MESSAGE PER PERSON PER IST DAY, in the database (W2: only live statuses count;
-- `unknown` counts too: it may have gone out).
create unique index if not exists uq_whatsapp_messages_person_day
  on screening_v2.whatsapp_messages (recipient_sha256, ist_date)
  where purpose in ('warm_notice', 'cold_question')
    and status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');
create unique index if not exists uq_whatsapp_messages_provider
  on screening_v2.whatsapp_messages (provider_sha256) where provider_sha256 is not null;
create index if not exists idx_whatsapp_messages_due
  on screening_v2.whatsapp_messages (created_at) where status in ('queued', 'sending');
create index if not exists idx_whatsapp_messages_thread
  on screening_v2.whatsapp_messages (thread_id, created_at);
create index if not exists idx_whatsapp_messages_day
  on screening_v2.whatsapp_messages (ist_date, purpose, status);

create table if not exists screening_v2.whatsapp_inbound_receipts (
  provider_sha256 text primary key,
  thread_id       uuid null references screening_v2.whatsapp_threads(id) on delete cascade,
  kind            text not null,
  class           text null,
  received_at     timestamptz not null,
  constraint chk_whatsapp_receipts_provider check (provider_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_whatsapp_receipts_kind check (kind in ('button', 'text', 'media', 'reaction', 'other')),
  constraint chk_whatsapp_receipts_class check (class is null or class ~ '^[a-z_]{1,24}$')
);
create index if not exists idx_whatsapp_receipts_received
  on screening_v2.whatsapp_inbound_receipts (received_at);
create index if not exists idx_whatsapp_receipts_thread
  on screening_v2.whatsapp_inbound_receipts (thread_id) where thread_id is not null;

create table if not exists screening_v2.whatsapp_chat_messages (
  id         uuid primary key default gen_random_uuid(),
  thread_id  uuid not null references screening_v2.whatsapp_threads(id) on delete cascade,
  direction  text not null,
  kind       text not null,
  body       text null,
  created_at timestamptz not null,
  constraint chk_whatsapp_chat_direction check (direction in ('in', 'out')),
  constraint chk_whatsapp_chat_kind check (kind in ('text', 'button', 'media')),
  constraint chk_whatsapp_chat_body check (body is null or length(body) <= 2000)
);
create index if not exists idx_whatsapp_chat_thread
  on screening_v2.whatsapp_chat_messages (thread_id, created_at);

create table if not exists screening_v2.whatsapp_chat_usage (
  ist_date date primary key,
  turns    integer not null default 0,
  constraint chk_whatsapp_chat_usage_turns check (turns >= 0)
);

comment on table screening_v2.whatsapp_control is
  '0216 WhatsApp: the switches (warm, cold, test mode, pause), each never on at release, and the '
  'sender heartbeat. Written by set_whatsapp_switch, the sender heartbeat and an automatic pause.';
comment on table screening_v2.whatsapp_threads is
  '0216 WhatsApp: one thread per application link. A sha256 of the number, never the number.';
comment on table screening_v2.whatsapp_messages is
  '0216 WhatsApp: the outbox and its statuses. A sha256 of Meta''s message id, never the id; no text.';
comment on table screening_v2.whatsapp_inbound_receipts is
  '0216 WhatsApp: one row per inbound Meta message (sha256 of its id) and its class code. No text, '
  'no number.';
comment on table screening_v2.whatsapp_chat_messages is
  '0216 WhatsApp: the ONLY place WhatsApp text is kept (W14): the candidate''s typed words, the '
  'labels of buttons they tapped, the chat replies. Read only by whatsapp_candidate_view and the '
  'chat claim. Deleted 90 days after the thread''s last activity and on erasure.';

do $$
declare t text;
begin
  foreach t in array array['whatsapp_control', 'whatsapp_control_events', 'whatsapp_threads',
                           'whatsapp_messages', 'whatsapp_inbound_receipts', 'whatsapp_chat_messages',
                           'whatsapp_chat_usage'] loop
    execute format('alter table screening_v2.%I enable row level security', t);
    execute format('revoke all on screening_v2.%I from public, anon, authenticated', t);
    execute format('grant all privileges on screening_v2.%I to service_role', t);
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Constants (W17) and small helpers.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_wait_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 10 $$;
create or replace function screening_v2.whatsapp_question_hours()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 48 $$;
create or replace function screening_v2.whatsapp_retention_days()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 90 $$;

-- An IST time of day on the IST day of p_at (day_offset days later), as an instant.
create or replace function screening_v2.whatsapp_ist_at(p_at timestamptz, p_day_offset integer, p_time time)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select (((p_at at time zone 'Asia/Kolkata')::date + p_day_offset) + p_time) at time zone 'Asia/Kolkata';
$$;

-- The sender is healthy: its heartbeat is under 10 minutes old.
create or replace function screening_v2.whatsapp_sender_healthy(p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.sender_ok_at > p_now - make_interval(mins => screening_v2.whatsapp_wait_minutes())
                     from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- A 0208 test pass for (link, lane): active now (warm) or ever armed (cold, the stricter reading).
create or replace function screening_v2.whatsapp_link_pass(p_link_id uuid, p_lane text, p_now timestamptz,
                                                           p_active boolean)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select l.external_candidate_id is not null and exists (
             select 1 from screening_v2.phone_routing_test_passes t
              where t.mapping_id = l.job_mapping_id
                and t.lane = p_lane
                and t.external_candidate_id = l.external_candidate_id
                and t.armed_at <= p_now
                and (not p_active or (t.ended_at is null and t.expires_at > p_now)))
      from screening_v2.ashby_application_links l
     where l.id = p_link_id), false);
$$;

-- A thread whose question never reached the person: every try failed or expired and nothing was ever
-- answered, closed or held. It made no promise, so the cold rule treats it like no thread at all.
create or replace function screening_v2.whatsapp_never_asked(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.whatsapp_threads t
     where t.id = p_thread_id
       and t.question_sent_at is null and t.answer is null and t.closed_reason is null
       and t.opted_out_at is null and t.last_inbound_at is null and t.pending_confirm is null
       and not t.needs_team
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = t.id and m.purpose = 'cold_question'
                          and m.status in ('queued', 'sending')));
$$;

-- Cold WhatsApp is in force for a cold link (W1): cold was ever switched on, or the test mode was
-- ever on and the link has a 0208 cold test pass, or the link has a thread that may have been asked.
create or replace function screening_v2.whatsapp_cold_in_force(p_link_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select c.cold_first_on_at is not null
        or (c.tests_first_on_at is not null and screening_v2.whatsapp_link_pass(p_link_id, 'cold', p_now, false))
        or exists (select 1 from screening_v2.whatsapp_threads t
                    where t.application_link_id = p_link_id and not screening_v2.whatsapp_never_asked(t.id))
      from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- Warm notices are in force for a Hello Christy link now: warm on, or the test mode on and an active
-- 0208 warm test pass; never while paused.
create or replace function screening_v2.whatsapp_warm_in_force(p_link_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select c.paused_at is null
       and (c.warm_on or (c.tests_on and screening_v2.whatsapp_link_pass(p_link_id, 'warm', p_now, true)))
      from screening_v2.whatsapp_control c where c.control_key = 'default'), false);
$$;

-- A warm cycle needs no notice now: it was dialled already (any attempt but an abandoned
-- infra_deferred one), or its notice went out (or may have) on an earlier IST day.
create or replace function screening_v2.whatsapp_cycle_announced(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.phone_call_attempts a
                  where a.engagement_id = p_engagement_id
                    and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))
      or exists (select 1 from screening_v2.whatsapp_messages m
                  where m.engagement_id = p_engagement_id and m.purpose = 'warm_notice'
                    and m.ist_date < screening_v2.phone_ist_date(p_now)
                    and m.status in ('sent', 'delivered', 'read', 'unknown'));
$$;

-- An honoured Call now stamp: exactly list_phone_call_now_due's predicate (0214), for one row (W13).
create or replace function screening_v2.whatsapp_call_now_honoured(p_engagement_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.partner_assessments a
        on l.provider = 'ashby' and a.external_application_id = l.external_application_id
     where e.id = p_engagement_id
       and a.call_now
       and a.call_now_outcome = 'stamped'
       and a.state in ('starting', 'active')
       and e.call_now_at is not null
       and e.call_now_at <= p_now
       and e.call_now_at > p_now - interval '30 minutes'
       and not exists (select 1 from screening_v2.phone_call_attempts x
                        where x.engagement_id = e.id and x.created_at >= a.call_now_requested_at
                          and (x.state <> 'abandoned' or x.abandon_reason is distinct from 'infra_deferred')));
$$;

-- The dialler cannot call a warm row now (F5): halted, a test gate armed, calling hours closed, or
-- the fleet's daily cap reached. The planner writes no notice then, and the gate never waits for one.
create or replace function screening_v2.whatsapp_warm_hold(p_now timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_gate jsonb;
begin
  if not screening_v2.phone_ist_window_open(p_now) then
    return true;
  end if;
  v_gate := screening_v2.phone_due_gate(p_now);
  return coalesce((v_gate -> 'admission' ->> 'halted')::boolean, true)
      or jsonb_typeof(v_gate -> 'test_gate') = 'object'
      or (select count(*) from screening_v2.phone_call_attempts a
           where a.ist_date = screening_v2.phone_ist_date(p_now)
             and a.kind in ('initial', 'no_answer_retry', 'scheduled')
             and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred'))
         >= coalesce(screening_v2.phone_max_daily_dials(), 2147483647);
end;
$$;

-- The notice that governs a warm cycle today: its own notice of the IST day; when that was skipped
-- because the person already had their one first message of the day (person_day), that message,
-- so the call waits for the notice the person actually got. Null row when there is none.
create or replace function screening_v2.whatsapp_governing_notice(p_engagement_id uuid, p_now timestamptz)
returns screening_v2.whatsapp_messages
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_own screening_v2.whatsapp_messages%rowtype;
  v_other screening_v2.whatsapp_messages%rowtype;
begin
  select * into v_own from screening_v2.whatsapp_messages m
   where m.engagement_id = p_engagement_id and m.purpose = 'warm_notice'
     and m.ist_date = screening_v2.phone_ist_date(p_now);
  if v_own.id is not null and v_own.status = 'skipped' and v_own.failure_code = 'person_day' then
    select * into v_other from screening_v2.whatsapp_messages m
     where m.recipient_sha256 = v_own.recipient_sha256 and m.ist_date = v_own.ist_date
       and m.purpose in ('warm_notice', 'cold_question') and m.id <> v_own.id
       and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')
     order by m.created_at, m.id
     limit 1;
    if v_other.id is not null then
      return v_other;
    end if;
  end if;
  return v_own;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The gate.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- First match. Reads by primary key (control row, engagement, link, thread, today's notice). The
-- setting hiku.whatsapp_gate = 'bypass' answers ok: ONLY whatsapp_dialable_ungated and
-- whatsapp_row_ready set it, in their own body, and put the old value back, so it holds for that one
-- call (an error rolls it back with the statement): "would this row be dialable if the WhatsApp gate
-- were passed". It is NOT a SET clause on the function: the role that applies migrations in
-- production is no superuser and may not create one with a custom setting.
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
  -- The candidate's own deferral wins on both lanes, over a Yes and over Call now (W13, F1), for every
  -- kind but reconnect. Once it has passed: a warm cycle is dialled with no new notice (W12); a cold
  -- one goes back to its rule (a Yes calls). A slot the candidate booked on a call is their later word
  -- (a booked cycle refuses "tomorrow"), so it is kept; a slot booked by staff waits like Call now.
  if v_thr.id is not null and v_thr.deferred_until is not null and v_thr.deferral_cycle = v_eng.cycle_number then
    if v_thr.deferred_until > p_now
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

-- When a warm wait ends (Meta's acceptance of the governing notice + 10 minutes), or null.
create or replace function screening_v2.whatsapp_wait_until(p_engagement_id uuid, p_now timestamptz)
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case when (n).status in ('sent', 'delivered', 'read')
              then (n).sent_at + make_interval(mins => screening_v2.whatsapp_wait_minutes()) end
    from (select screening_v2.whatsapp_governing_notice(p_engagement_id, p_now) as n) x;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The three re-declared phone functions (newest body byte for byte plus marked 0216 hunks).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- "Would this row be dialable if the WhatsApp gate were passed": phone_due_row_dialable with the
-- gate answering ok for this one call (the old value is put back before it returns).
create or replace function screening_v2.whatsapp_dialable_ungated(p_engagement_id uuid, p_now timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_prior text := coalesce(current_setting('hiku.whatsapp_gate', true), '');
  v_ok    boolean;
begin
  perform pg_catalog.set_config('hiku.whatsapp_gate', 'bypass', true);
  v_ok := screening_v2.phone_due_row_dialable(p_engagement_id, p_now);
  perform pg_catalog.set_config('hiku.whatsapp_gate', v_prior, true);
  return v_ok;
end;
$$;

-- phone_route_admit: 0208, byte for byte, plus two 0216 hunks.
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

-- phone_due_row_dialable: 0208, byte for byte, plus one 0216 hunk after the 0208 routing hunk.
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

comment on function screening_v2.phone_due_row_dialable(uuid, timestamptz) is
  '0186 (M045 S5a): whether one due phone engagement can dial now: the runtime''s appointment and '
  'bound-session gates plus every benign row refusal of the admission function (0130), in '
  'admission''s order, each one index lookup for this row. Starving refusals keep the row. '
  'Read-only; never returns a number. Service-role-only. 0208: a row whose routing verdict is '
  'a lane refusal (lane_off, lane_no_agent, lane_agent_type) is not dialable now. 0216: a row the '
  'WhatsApp gate holds is not dialable now.';

-- phone_due_sibling_blocked: 0186, byte for byte, plus one 0216 hunk on its last line.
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

comment on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean) is
  '0186 (M045 S5a): SIBLING BLOCK, kept to match the legacy pass; removing it is the owner''s '
  'decision. True when the same candidate has another due engagement the legacy pass would claim '
  'first and that list_phone_due drops. Read-only. Service-role-only. 0216: a sibling held only by '
  'the WhatsApp gate (eligible, no live booking, no dial today) does not block.';

-- "Ready for a warm notice": dialable with the WhatsApp gate passed and not sibling-blocked, read as
-- the due read reads it (the same backoff and phone_parsing hold the API's due read passes).
create or replace function screening_v2.whatsapp_row_ready(
  p_engagement_id uuid, p_now timestamptz, p_exclude_phone_parsing boolean)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_prior text := coalesce(current_setting('hiku.whatsapp_gate', true), '');
  v_ok    boolean;
begin
  perform pg_catalog.set_config('hiku.whatsapp_gate', 'bypass', true);
  v_ok := screening_v2.phone_due_row_dialable(p_engagement_id, p_now)
          and not screening_v2.phone_due_sibling_blocked(p_engagement_id, p_now, 0, p_exclude_phone_parsing);
  perform pg_catalog.set_config('hiku.whatsapp_gate', v_prior, true);
  return v_ok;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6a. Closing a cycle, queueing a reply.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Close the link's newest cycle as cancelled / p_reason when it is WAITING (pending_prereqs,
-- eligible, awaiting_retry) with no live booking: never a call in progress, never a booked callback.
-- Locks in the phone lane's order (advisory 'ashby_phone_engagement' on the link, the link, the
-- engagement), after an unlocked peek, as 0213 partner_stop_phone does. One ledger row
-- `whatsapp:<engagement>` / engagement.whatsapp_closed. Answers closed | busy | nothing | invalid.
create or replace function screening_v2.whatsapp_close_cycle(p_link_id uuid, p_reason text, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_peek screening_v2.phone_engagements%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
begin
  if p_link_id is null or p_now is null or p_reason is null or p_reason not in (
       'whatsapp_not_interested', 'whatsapp_no_reply', 'whatsapp_undeliverable', 'whatsapp_opt_out') then
    return 'invalid';
  end if;
  select e.* into v_peek from screening_v2.phone_engagements e
   where e.application_link_id = p_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  if v_peek.id is null or v_peek.terminal_at is not null then
    return 'nothing';
  end if;
  if v_peek.state not in ('pending_prereqs', 'eligible', 'awaiting_retry') then
    return 'busy';
  end if;
  perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(p_link_id::text));
  perform 1 from screening_v2.ashby_application_links where id = p_link_id for update;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = p_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1
   for update;
  if v_eng.id is null or v_eng.terminal_at is not null then
    return 'nothing';
  end if;
  if v_eng.state not in ('pending_prereqs', 'eligible', 'awaiting_retry')
     or exists (select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')) then
    return 'busy';
  end if;
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = p_reason, terminal_at = p_now,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'whatsapp:' || v_eng.id::text, v_eng.id, null, null,
     'engagement.whatsapp_closed', p_now, true, null,
     jsonb_build_object('prior_state', v_eng.state, 'reason', p_reason, 'site', 'whatsapp'),
     p_now)
  on conflict (source, provider_event_id) do nothing;
  return 'closed';
end;
$$;

-- One reply in the outbox (a code; the API renders the words from texts.ts). Sent only within 24
-- hours of the candidate's last message (the claim checks it).
create or replace function screening_v2.whatsapp_queue_reply(
  p_thread_id uuid, p_code text, p_now timestamptz, p_chat_message_id uuid default null)
returns uuid
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  insert into screening_v2.whatsapp_messages
    (thread_id, purpose, reply_code, chat_message_id, status, recipient_sha256, ist_date, created_at, status_at)
  select t.id, 'reply', p_code, p_chat_message_id, 'queued', t.recipient_sha256,
         screening_v2.phone_ist_date(p_now), p_now, p_now
    from screening_v2.whatsapp_threads t
   where t.id = p_thread_id
  returning id;
$$;

-- The words for a cold Yes (m13, m17): "shortly" only when the row can really be called now with at
-- least 30 minutes of calling hours left; "when calling hours open at 9 AM" outside them; else "soon".
create or replace function screening_v2.whatsapp_yes_reply_code(p_engagement_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when not screening_v2.phone_ist_window_open(p_now) then 'yes_out_of_hours'
    when p_now > screening_v2.whatsapp_ist_at(p_now, 0, screening_v2.phone_ist_window_close_at())
                 - interval '30 minutes' then 'yes_soon'
    when p_engagement_id is not null and screening_v2.whatsapp_row_ready(p_engagement_id, p_now, false)
      then 'yes_in_hours'
    else 'yes_soon'
  end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The sender.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_heartbeat(p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  update screening_v2.whatsapp_control set sender_ok_at = p_now where control_key = 'default';
  return jsonb_build_object('status', 'ok');
end;
$$;

-- Plan first messages (W2, W6). Under the control row lock (one planner at a time).
-- COLD: one question per application, 09:00 to 20:00 IST, for an eligible cold cycle that has no
--   dial yet, routing verdict ok, a valid Indian mobile, not suppressed, the number never opted out,
--   while cold (or the test mode with the link's active 0208 cold pass) is on and not paused. At most
--   half the daily cap. A cold row is never skipped: without a question it is not called.
-- WARM: only while the dialler can call now (not halted, no test gate armed, fleet cap not reached,
--   calling hours open). For each warm row ready now (dialable with the gate passed, not
--   sibling-blocked, no dial in the cycle, no deferral, no honoured Call now stamp, no notice today),
--   in the due read's order: a `queued` notice, or a terminal `skipped` notice with its code
--   (cutoff: under 30 minutes of calling hours left; opted_out; person_day: another first message to
--   this number today; daily_cap; queue_slow: pacing held it 30 minutes after it became ready).
--   Pacing: while p_in_flight_max notices are in flight (today, live status, the cycle still
--   eligible and not dialled since), or any of them is older than 30 minutes, no new notice.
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
         and e.state = 'eligible'
         and e.terminal_at is null
         and not exists (select 1 from screening_v2.phone_call_attempts a
                          where a.engagement_id = e.id and a.created_at >= m.created_at)
         and not exists (select 1 from screening_v2.whatsapp_threads t
                          where t.id = m.thread_id and t.deferral_cycle = e.cycle_number
                            and t.deferred_until is not null)
         -- only a notice whose row can still be dialled today counts (F15)
         and (e.next_eligible_at is null or e.next_eligible_at <= v_close - interval '30 minutes')
         and screening_v2.whatsapp_row_ready(e.id, greatest(p_now, coalesce(e.next_eligible_at, p_now)), v_excl);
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

-- Claim due messages for sending (one pass): each re-checked under its row lock, then `sending`.
-- First messages: paused -> warm skipped (W2), cold left queued; another IST day -> expired; the cycle
-- no longer waiting, the number opted out or suppressed, the window cut-off, a deferral, a dial or an
-- honoured Call now since -> warm skipped / cold failed (the planner may ask a cold one again).
-- Replies: only within 24 hours of the candidate's last message, and only to the number that wrote.
-- Returns the number, the candidate's name and the job title for the one Meta call; the API never
-- stores or logs them.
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

-- A cold question's try did not reach the person (F7): after the third claimed try the question is
-- closed as undeliverable (the cycle is not called). Fewer: the thread stays open and the planner
-- asks again on the next IST day.
create or replace function screening_v2.whatsapp_cold_try_failed(p_thread_id uuid, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if v_thr.id is null or v_thr.closed_reason is not null or v_thr.answer is not null
     or v_thr.last_inbound_at is not null then
    return;
  end if;
  -- The 48 hours run from the newest question that did not fail, or not at all: a question that was
  -- accepted and then failed was never delivered, so it must not close as "no reply".
  update screening_v2.whatsapp_threads
     set question_sent_at = (select max(coalesce(m.sent_at, m.claimed_at)) from screening_v2.whatsapp_messages m
                              where m.thread_id = v_thr.id and m.purpose = 'cold_question'
                                and m.status in ('sent', 'delivered', 'read', 'unknown')),
         updated_at = p_now
   where id = v_thr.id;
  if (select count(*) from screening_v2.whatsapp_messages m
       where m.thread_id = v_thr.id and m.purpose = 'cold_question' and m.attempts > 0) >= 3 then
    update screening_v2.whatsapp_threads
       set closed_reason = 'whatsapp_undeliverable', closed_at = p_now, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_close_cycle(v_thr.application_link_id, 'whatsapp_undeliverable', p_now);
  end if;
end;
$$;

-- Settle one claimed message. p_outcome: sent | failed | unknown. p_failure_kind (failed): recipient (not on
-- WhatsApp, opted out of marketing: a cold question is then undeliverable and its cycle closed),
-- account (spam limit, template paused, policy block, token: the sender pauses itself), transient
-- (Meta busy: 429 or a 5xx with an error body: queued again up to 3 tries within 10 minutes, then
-- meta_unavailable), later (131049, 130472: a cold question is asked again the next IST day, three
-- tries in all, F7) or other. `unknown` (F11): we cannot know whether Meta accepted a first message
-- (timeout, connection lost after sending, a 2xx without an id); it is never sent again by itself
-- (a cold question may be asked once more the next IST day when nothing came back in 24 hours). A
-- reply with an unknown outcome is retried as transient. Only a `sending` row moves.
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

-- Delivery statuses from the webhook, idempotent. Furthest wins (sent < delivered < read); failed is
-- final unless delivered or read already arrived. p_items: [{id_sha, status, code?, kind?}].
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6b. What a reply does (code only, W9): a button, a whole-message match of the code lists, or a
-- tap on a confirmation the code sent. The model never causes a state change.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- p_action: yes | no | tomorrow | stop | stop_maybe | later | keep | other | media | ambiguous.
-- While paused (W3) STOP, Don't call me, Not interested, Yes and tomorrow still take effect and get
-- their fixed reply; anything else is kept for the team with no reply. Answers a code.
create or replace function screening_v2.whatsapp_apply_action(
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
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_cand    uuid;
  v_link    uuid;
  v_today   date := screening_v2.phone_ist_date(p_now);
  v_open    boolean;
  v_action  text := p_action;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return 'no_thread';
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  -- An opted-out number gets nothing more from us (do-not-call is lifted only by an operator).
  if v_thr.opted_out_at is not null then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = v_thr.id;
    return 'opted_out';
  end if;
  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null;

  -- "Call me" on a confirmation: on an unanswered cold question that is a Yes (a tap); else it only
  -- clears the confirmation.
  if v_action = 'keep' then
    v_action := case when v_open then 'yes' else 'keep' end;
  end if;
  -- "Call me later" on the STOP confirmation: keep the application, call another day.
  if v_action = 'later' then
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null
     where id = v_thr.id;
    v_thr.pending_confirm := null;
    v_action := case when v_open then 'buttons' else 'tomorrow' end;
  end if;

  if v_action = 'stop' then
    -- THE WHOLE LINE (0094 do-not-call), every application on it, then the waiting cycles closed.
    for v_cand in select distinct t.candidate_id from screening_v2.whatsapp_threads t
                   where t.recipient_sha256 = v_thr.recipient_sha256 loop
      perform screening_v2.suppress_candidate_phone(v_cand, 'candidate_opt_out', 'candidate', null, p_now);
    end loop;
    update screening_v2.whatsapp_threads
       set opted_out_at = coalesce(opted_out_at, p_now), pending_confirm = null, pending_confirm_at = null,
           chat_pending_at = null, last_activity_at = p_now, updated_at = p_now
     where recipient_sha256 = v_thr.recipient_sha256;
    for v_link in select t.application_link_id from screening_v2.whatsapp_threads t
                   where t.recipient_sha256 = v_thr.recipient_sha256 loop
      perform screening_v2.whatsapp_close_cycle(v_link, 'whatsapp_opt_out', p_now);
    end loop;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'stop', p_now);
    return 'stop';
  end if;

  if v_action = 'stop_maybe' then
    update screening_v2.whatsapp_threads
       set pending_confirm = 'stop', pending_confirm_at = p_now, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_stop', p_now);
    return 'stop_maybe';
  end if;

  -- An older message never overrides a newer answer (F10): by the message's own time.
  if v_action in ('yes', 'no', 'tomorrow') and v_thr.answer_at is not null and p_at is not null
     and p_at < v_thr.answer_at then
    return 'stale';
  end if;

  if v_action = 'yes' then
    if v_thr.lane <> 'cold' then
      update screening_v2.whatsapp_threads
         set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
       where id = v_thr.id and pending_confirm in ('yes', 'no', 'tomorrow');
      return 'ack';         -- a warm "yes" needs nothing: the call is coming
    end if;
    if v_thr.answer = 'yes' then
      return 'yes_again';
    end if;
    if v_thr.closed_reason is not null or v_thr.answer = 'no' or v_eng.id is null or v_eng.terminal_at is not null then
      -- A LATE YES: no automatic call (the closed cycle stays closed). The team sees it; the answer
      -- is now yes, so an HR re-screen (a new cycle) calls without asking again.
      update screening_v2.whatsapp_threads
         set late_yes_at = coalesce(late_yes_at, p_now), needs_team = true,
             answer = 'yes', answer_at = coalesce(p_at, p_now), answer_source = p_source,
             last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'late_yes', p_now);
      return 'late_yes';
    end if;
    update screening_v2.whatsapp_threads
       set answer = 'yes', answer_at = p_at, answer_source = p_source,
           pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, screening_v2.whatsapp_yes_reply_code(v_eng.id, p_now), p_now);
    return 'yes';
  end if;

  if v_action = 'no' then
    if v_thr.answer = 'no' then
      return 'no_again';
    end if;
    -- A typed "no" on a warm notice may not mean "do not call me" (F6): the two confirmation buttons,
    -- and nothing changes until the tap. The tapped button acts at once.
    if v_thr.lane <> 'cold' and p_source is distinct from 'button' then
      update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_no', p_now);   -- replies go out while paused too
      return 'confirm_no';
    end if;
    update screening_v2.whatsapp_threads
       set answer = 'no', answer_at = p_at, answer_source = p_source,
           closed_reason = coalesce(closed_reason, 'whatsapp_not_interested'),
           closed_at = coalesce(closed_at, p_now),
           pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
     where id = v_thr.id;
    if screening_v2.whatsapp_close_cycle(v_thr.application_link_id, 'whatsapp_not_interested', p_now) = 'busy' then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
    end if;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'not_interested', p_now);
    return 'no';
  end if;

  if v_action = 'tomorrow' then
    if v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes' then
      v_action := 'buttons';   -- a cold lead must still say Yes
    elsif v_eng.id is null or v_eng.terminal_at is not null
          or v_eng.state not in ('pending_prereqs', 'eligible', 'awaiting_retry') then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'fallback', p_now);
      return 'tomorrow_refused';
    elsif v_thr.deferral_cycle = v_eng.cycle_number and v_thr.deferrals >= 2 then
      update screening_v2.whatsapp_threads set needs_team = true, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'no_more_deferrals', p_now);
      return 'tomorrow_refused';
    else
      update screening_v2.whatsapp_threads
         set deferred_until = screening_v2.whatsapp_ist_at(p_now, 1, screening_v2.phone_ist_window_open_at())
                              + make_interval(mins => screening_v2.whatsapp_wait_minutes()),
             deferrals = case when deferral_cycle = v_eng.cycle_number then deferrals + 1 else 1 end,
             deferral_cycle = v_eng.cycle_number,
             pending_confirm = null, pending_confirm_at = null, last_activity_at = p_now, updated_at = p_now
       where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'tomorrow', p_now);
      return 'tomorrow';
    end if;
  end if;

  if v_action = 'keep' then
    update screening_v2.whatsapp_threads
       set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
     where id = v_thr.id;
    return 'keep';
  end if;

  -- Anything else: kept for the hiring team. A cold thread with any reply is never closed as "no
  -- reply" (W10).
  if v_thr.lane = 'cold' or v_action in ('ambiguous', 'buttons') or not coalesce(p_chat_enabled, false) then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  end if;
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
  if coalesce(p_paused, false) then
    return 'kept';
  end if;
  if v_action = 'media' then
    if v_thr.media_reply_day is distinct from v_today then
      update screening_v2.whatsapp_threads set media_reply_day = v_today where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'media', p_now);
    end if;
    return 'media';
  end if;
  if v_action = 'other' and coalesce(p_chat_enabled, false)
     and v_thr.chat_limited_day is distinct from v_today then
    update screening_v2.whatsapp_threads set chat_pending_at = p_now where id = v_thr.id;
    return 'chat';
  end if;
  perform screening_v2.whatsapp_queue_reply(
    v_thr.id, case when v_open and v_action <> 'ambiguous' then 'fallback_buttons' else 'fallback' end, p_now);
  return 'fallback';
end;
$$;

-- The webhook's one RPC (W3): receipts (a digest of Meta's id; a duplicate is dropped), the words
-- kept (W14), and every state change a button or a code list allows, in ONE transaction, so a STOP
-- is recorded before Meta gets its 200. p_items: [{mid_sha, from_sha, context_sha?, thread_hint?,
-- kind: button|text|media|reaction|other, choice?, class?, text?, label?, at}]. Matching: the quoted
-- message (context) or the interactive button's thread, each only when the sender's digest is the
-- thread's; else the one thread written to this number in the last 7 days; several: only a STOP acts
-- (for the line), anything else gets the fixed reply. Messages older than 7 days or more than 5
-- minutes ahead are kept as receipts only (m5). A STOP always acts (F4): it matches any thread of the
-- number whatever its age, and with no thread left it still suppresses every candidate with the number.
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
    end if;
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
    v_done := screening_v2.whatsapp_apply_action(
      v_thr, v_action, case when v_kind = 'button' then 'button' else 'text' end,
      v_at, v_paused, p_chat_enabled, p_now);
    v_actions := v_actions || jsonb_build_object(v_done, coalesce((v_actions ->> v_done)::integer, 0) + 1);
  end loop;
  return jsonb_build_object('status', 'ok', 'received', v_received, 'duplicates', v_dupes,
                            'matched', v_matched, 'actions', v_actions);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. The chat (the API runs it only with WHATSAPP_CHAT_ENABLED). The model writes words; code
-- decides. Limits: 6 model replies per thread per IST day, 20 per cycle, p_daily_turns overall; over
-- a limit the fixed reply once, then silence until the next day (STOP and buttons still work).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_chat_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_cap   integer := greatest(0, least(coalesce(p_daily_turns, 300), 100000));
  v_today date;
  v_used  integer;
  v_cycle integer;
  v_items jsonb := '[]'::jsonb;
  v_hist  jsonb;
  v_title text;
  v_jd    text;
  v_limited integer := 0;
  t       screening_v2.whatsapp_threads%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  insert into screening_v2.whatsapp_chat_usage (ist_date, turns) values (v_today, 0)
  on conflict (ist_date) do nothing;
  for t in
    select * from screening_v2.whatsapp_threads w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit v_lim
     for update skip locked
  loop
    if t.opted_out_at is not null then
      update screening_v2.whatsapp_threads set chat_pending_at = null, chat_lease_until = null where id = t.id;
      continue;
    end if;
    select e.cycle_number into v_cycle from screening_v2.phone_engagements e
     where e.application_link_id = t.application_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc limit 1;
    if t.chat_day is distinct from v_today then
      t.chat_turns_day := 0;
    end if;
    if t.chat_cycle is distinct from v_cycle then
      t.chat_turns_cycle := 0;
    end if;
    select u.turns into v_used from screening_v2.whatsapp_chat_usage u where u.ist_date = v_today for update;
    if t.chat_turns_day >= 6 or t.chat_turns_cycle >= 20 or v_used >= v_cap then
      if t.chat_limited_day is distinct from v_today then
        perform screening_v2.whatsapp_queue_reply(
          t.id, case when t.lane = 'cold' and t.answer is null and t.closed_reason is null
                     then 'fallback_buttons' else 'fallback' end, p_now);
      end if;
      update screening_v2.whatsapp_threads
         set chat_pending_at = null, chat_lease_until = null, needs_team = true, chat_limited_day = v_today,
             chat_day = v_today, chat_turns_day = t.chat_turns_day, chat_cycle = v_cycle,
             chat_turns_cycle = t.chat_turns_cycle
       where id = t.id;
      v_limited := v_limited + 1;
      continue;
    end if;
    update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
    update screening_v2.whatsapp_threads
       set chat_lease_until = p_now + interval '2 minutes',
           chat_day = v_today, chat_turns_day = t.chat_turns_day + 1,
           chat_cycle = v_cycle, chat_turns_cycle = t.chat_turns_cycle + 1
     where id = t.id;
    select coalesce(nullif(btrim(m.label), ''), ro.title), left(coalesce(ro.jd, ''), 4000)
      into v_title, v_jd
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
      left join screening_v2.roles ro on ro.id = m.role_id
     where l.id = t.application_link_id;
    -- The last 10 messages, oldest first: the candidate's words and buttons, our chat replies (text),
    -- our first messages and fixed replies (codes; the API renders them, the name left out, m9).
    select coalesce(jsonb_agg(h.item order by h.at, h.ord), '[]'::jsonb) into v_hist
      from (
        select x.item, x.at, x.ord from (
          select jsonb_build_object('from', case when cm.direction = 'in' then 'candidate' else 'christy' end,
                                    'kind', cm.kind, 'text', left(cm.body, 1000)) as item,
                 cm.created_at as at, 1 as ord
            from screening_v2.whatsapp_chat_messages cm where cm.thread_id = t.id
          union all
          select jsonb_build_object('from', 'christy',
                                    'kind', case when wm.purpose = 'reply' then 'reply' else 'template' end,
                                    'code', case when wm.purpose = 'reply' then wm.reply_code else t.lane end),
                 coalesce(wm.sent_at, wm.created_at), 0
            from screening_v2.whatsapp_messages wm
           where wm.thread_id = t.id and wm.status in ('sent', 'delivered', 'read', 'unknown')
             and wm.chat_message_id is null
          order by 2 desc, 3 desc
          limit 10) x) h;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'thread_id', t.id,
      'lane', t.lane,
      'state', coalesce(screening_v2.whatsapp_thread_state(t.id), 'none'),
      'claimed_at', p_now,
      'job_title', v_title,
      'job_description', v_jd,
      'deferrals_left', case when t.deferral_cycle = v_cycle then greatest(0, 2 - t.deferrals) else 2 end,
      'chat', v_hist));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'limited', v_limited);
end;
$$;

-- Settle one chat turn. p_kind: reply (the model's words, already filtered by the API) | confirm
-- (buttons for a proposed state change: yes on an unanswered cold question, no, stop, tomorrow) |
-- handoff | fallback. Nothing here changes an answer, a deferral or a do-not-call (W9).
create or replace function screening_v2.whatsapp_chat_settle(
  p_thread_id  uuid,
  p_claimed_at timestamptz,
  p_kind       text,
  p_text       text,
  p_action     text,
  p_now        timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_msg  uuid;
  v_kind text := p_kind;
  v_open boolean;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now)
     or p_kind is null or p_kind not in ('reply', 'confirm', 'handoff', 'fallback')
     or (p_kind = 'reply' and (p_text is null or btrim(p_text) = '' or length(p_text) > 1000))
     or (p_kind = 'confirm' and (p_action is null or p_action not in ('yes', 'no', 'stop', 'tomorrow'))) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.whatsapp_threads
     set chat_lease_until = null,
         chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
         last_activity_at = p_now, updated_at = p_now
   where id = v_thr.id;
  if v_thr.opted_out_at is not null then
    return jsonb_build_object('status', 'ok', 'sent', 'none');
  end if;
  v_open := v_thr.lane = 'cold' and v_thr.answer is null and v_thr.closed_reason is null;
  -- A proposal that does not fit the thread becomes the fixed reply.
  if v_kind = 'confirm' and ((p_action = 'yes' and not v_open)
                             or (p_action = 'tomorrow' and v_thr.lane = 'cold' and v_thr.answer is distinct from 'yes')) then
    v_kind := 'fallback';
  end if;
  if v_kind = 'reply' then
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
    values (v_thr.id, 'out', 'text', p_text, p_now)
    returning id into v_msg;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'chat', p_now, v_msg);
    return jsonb_build_object('status', 'ok', 'sent', 'chat');
  end if;
  if v_kind = 'confirm' then
    -- A model-proposed STOP sends the two buttons and nothing else (F2): no hold, no expiry, no
    -- state. Either tap acts as it does for the code's own confirmation.
    if p_action <> 'stop' then
      update screening_v2.whatsapp_threads
         set pending_confirm = p_action, pending_confirm_at = p_now
       where id = v_thr.id;
    end if;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'confirm_' || p_action, p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'confirm_' || p_action);
  end if;
  update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  if v_kind = 'handoff' then
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'handoff', p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'handoff');
  end if;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, case when v_open then 'fallback_buttons' else 'fallback' end, p_now);
  return jsonb_build_object('status', 'ok', 'sent', 'fallback');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8a. What a thread says, in coarse stored codes (never "because time passed", m3).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- For a link and the cycle the Ashby facts report: {lane, state, at, until, needs_team} or null when
-- no thread exists or it has nothing to say yet. cold: opted_out | late_yes | deferred | yes | no |
-- undeliverable | no_reply | asked | not_asked. warm: opted_out | no | deferred | notice_sent |
-- notice_failed | notice_skipped.
create or replace function screening_v2.whatsapp_phone_facts(p_link_id uuid, p_engagement_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr   screening_v2.whatsapp_threads%rowtype;
  v_cycle integer;
  v_msg   screening_v2.whatsapp_messages%rowtype;
  v_state text;
  v_at    timestamptz;
  v_until timestamptz;
begin
  if p_link_id is null then
    return null;
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where application_link_id = p_link_id;
  if not found then
    return null;
  end if;
  select e.cycle_number into v_cycle from screening_v2.phone_engagements e where e.id = p_engagement_id;
  if v_thr.opted_out_at is not null or v_thr.closed_reason = 'whatsapp_opt_out' then
    v_state := 'opted_out';
    v_at := coalesce(v_thr.opted_out_at, v_thr.closed_at);
  elsif v_thr.lane = 'cold' then
    if v_thr.late_yes_at is not null then
      v_state := 'late_yes'; v_at := v_thr.late_yes_at;
    elsif v_thr.answer = 'yes' and v_thr.deferred_until is not null and v_thr.deferral_cycle = v_cycle then
      v_state := 'deferred'; v_at := v_thr.answer_at; v_until := v_thr.deferred_until;
    elsif v_thr.answer = 'yes' then
      v_state := 'yes'; v_at := v_thr.answer_at;
    elsif v_thr.answer = 'no' then
      v_state := 'no'; v_at := v_thr.answer_at;
    elsif v_thr.closed_reason = 'whatsapp_undeliverable' then
      v_state := 'undeliverable'; v_at := v_thr.closed_at;
    elsif v_thr.closed_reason = 'whatsapp_no_reply' then
      v_state := 'no_reply'; v_at := v_thr.closed_at;
    elsif v_thr.question_sent_at is not null then
      v_state := 'asked'; v_at := v_thr.question_sent_at;
      v_until := v_thr.question_sent_at + make_interval(hours => screening_v2.whatsapp_question_hours());
    elsif v_thr.not_asked_at is not null then
      v_state := 'not_asked'; v_at := v_thr.not_asked_at;
    end if;
  else
    if v_thr.answer = 'no' then
      v_state := 'no'; v_at := v_thr.answer_at;
    elsif v_thr.deferred_until is not null and v_thr.deferral_cycle = v_cycle then
      v_state := 'deferred'; v_at := v_thr.updated_at; v_until := v_thr.deferred_until;
    else
      select * into v_msg from screening_v2.whatsapp_messages m
       where m.engagement_id = p_engagement_id and m.purpose = 'warm_notice'
         and m.status not in ('queued', 'sending')
       order by m.created_at desc, m.id desc
       limit 1;
      if v_msg.id is not null then
        v_state := case when v_msg.status in ('sent', 'delivered', 'read') then 'notice_sent'
                        when v_msg.status = 'skipped' then 'notice_skipped'
                        else 'notice_failed' end;
        v_at := coalesce(v_msg.sent_at, v_msg.created_at);
      end if;
    end if;
  end if;
  if v_state is null then
    return null;
  end if;
  return jsonb_build_object('lane', v_thr.lane, 'state', v_state, 'at', v_at, 'until', v_until,
                            'needs_team', v_thr.needs_team);
end;
$$;

-- The state code of a thread for its newest cycle (the HIKU panel and the chat input).
create or replace function screening_v2.whatsapp_thread_state(p_thread_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(
           screening_v2.whatsapp_phone_facts(t.application_link_id, (
             select e.id from screening_v2.phone_engagements e
              where e.application_link_id = t.application_link_id
              order by e.cycle_number desc, e.created_at desc, e.id desc limit 1)) ->> 'state',
           case when t.lane = 'cold' then 'not_asked' else 'notice_pending' end)
    from screening_v2.whatsapp_threads t
   where t.id = p_thread_id;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8b. The reconcile (every 60 s; runs whenever the app secret is set, W3).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
--   1. sending for 5 minutes -> unknown (never sent again; a cold question counts as asked then).
--   2. queued first messages of an earlier IST day -> warm skipped / cold failed (expired); replies
--      queued for 24 hours -> failed.
--   3. cold verdicts that are final close the waiting cycle (W7), re-screens included: answer no ->
--      whatsapp_not_interested, opted out -> whatsapp_opt_out, undeliverable, no reply in 48 hours with
--      no message from the candidate -> whatsapp_no_reply. Never a cycle that already had a dial.
--   4. a STOP confirmation unanswered for 48 hours -> this application closed whatsapp_opt_out, no
--      number-wide do-not-call (W11).
--   5. a cold cycle in force, eligible for 24 hours and never asked -> the thread says not_asked
--      (Ashby: "Not asked on WhatsApp yet"); never a call.
--   6. retention: threads 90 days after their last activity when no cycle of the link is open;
--      receipts without a thread after 14 days; usage rows after 90 days.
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
                        where e.application_link_id = t.application_link_id and e.terminal_at is null)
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

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8c. The switches (CLI), the overview, the HIKU candidate page read.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- p_switch: warm | cold | tests | pause | cold_rule. Compare-and-set on version. Cold and the test
-- mode are refused while the sender has not run in the last 5 minutes (a cold lane without a sender
-- would hold every cold call). cold_rule (F3) can only be turned off, and only while cold and the
-- test mode are off: it ends the cold rule for every cold link with no thread (clears the cold and
-- test marks); links with a thread keep their promise. One audit row (codes only).
create or replace function screening_v2.set_whatsapp_switch(
  p_switch           text,
  p_on               boolean,
  p_expected_version integer,
  p_actor_id         uuid,
  p_now              timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_switch is null or p_switch not in ('warm', 'cold', 'tests', 'pause', 'cold_rule') or p_on is null
     or p_now is null or not isfinite(p_now) or (p_switch = 'cold_rule' and p_on) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  if p_on and p_switch in ('cold', 'tests')
     and (v_ctl.sender_ok_at is null or v_ctl.sender_ok_at < p_now - interval '5 minutes') then
    return jsonb_build_object('status', 'sender_not_running', 'version', v_ctl.version);
  end if;
  if p_switch = 'cold_rule' then
    if v_ctl.cold_on or v_ctl.tests_on then
      return jsonb_build_object('status', 'switch_still_on', 'version', v_ctl.version);
    end if;
    update screening_v2.whatsapp_control
       set cold_first_on_at = null, tests_first_on_at = null,
           version = version + 1, updated_at = p_now, updated_by = p_actor_id
     where control_key = 'default';
    insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
    values (p_now, p_actor_id, 'cold_rule', false, v_ctl.version + 1);
    return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
  end if;
  update screening_v2.whatsapp_control
     set warm_on = case when p_switch = 'warm' then p_on else warm_on end,
         cold_on = case when p_switch = 'cold' then p_on else cold_on end,
         tests_on = case when p_switch = 'tests' then p_on else tests_on end,
         warm_first_on_at = case when p_switch = 'warm' and p_on then coalesce(warm_first_on_at, p_now)
                                 else warm_first_on_at end,
         cold_first_on_at = case when p_switch = 'cold' and p_on then coalesce(cold_first_on_at, p_now)
                                 else cold_first_on_at end,
         tests_first_on_at = case when p_switch = 'tests' and p_on then coalesce(tests_first_on_at, p_now)
                                  else tests_first_on_at end,
         ever_on_at = case when p_on and p_switch in ('warm', 'cold', 'tests') then coalesce(ever_on_at, p_now)
                           else ever_on_at end,
         paused_at = case when p_switch = 'pause' then (case when p_on then p_now end) else paused_at end,
         pause_reason = case when p_switch = 'pause' then (case when p_on then 'operator' end) else pause_reason end,
         version = version + 1, updated_at = p_now, updated_by = p_actor_id
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor_id, p_switch, p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- Switches and today's counts (codes and numbers only), for the CLI and health.
create or replace function screening_v2.whatsapp_overview(p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'status', 'ok',
    'warm_on', c.warm_on, 'cold_on', c.cold_on, 'tests_on', c.tests_on,
    'warm_ever_on', c.warm_first_on_at is not null, 'cold_ever_on', c.cold_first_on_at is not null,
    'tests_ever_on', c.tests_first_on_at is not null,
    -- F3: the cold rule holds New Lead calls for links with no thread until the cold_rule reset.
    'cold_rule_in_force', c.cold_first_on_at is not null or c.tests_first_on_at is not null,
    'cold_threads', (select count(*) from screening_v2.whatsapp_threads t where t.lane = 'cold'),
    'paused', c.paused_at is not null, 'pause_reason', c.pause_reason,
    'sender_healthy', screening_v2.whatsapp_sender_healthy(p_now),
    'version', c.version,
    'today', (select coalesce(jsonb_object_agg(k.key, k.n), '{}'::jsonb) from (
                select m.purpose || ':' || m.status || coalesce(':' || m.failure_code, '') as key, count(*) as n
                  from screening_v2.whatsapp_messages m
                 where m.ist_date = screening_v2.phone_ist_date(p_now)
                 group by 1) k),
    -- F15: today's first messages not sent, by code.
    'skipped_today', (select coalesce(jsonb_object_agg(k.code, k.n), '{}'::jsonb) from (
                select coalesce(m.failure_code, 'none') as code, count(*) as n
                  from screening_v2.whatsapp_messages m
                 where m.ist_date = screening_v2.phone_ist_date(p_now)
                   and m.purpose in ('warm_notice', 'cold_question') and m.status in ('skipped', 'failed')
                 group by 1) k),
    'needs_team', (select count(*) from screening_v2.whatsapp_threads t where t.needs_team))
    from screening_v2.whatsapp_control c
   where c.control_key = 'default';
$$;

-- The read-only WhatsApp panel on the HIKU candidate page (W15). Staff access is checked by the
-- API route. Messages: our first messages and fixed replies as codes, the chat text, the candidate's
-- words; the API renders the codes from texts.ts. An empty list when nothing exists.
create or replace function screening_v2.whatsapp_candidate_view(p_candidate_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'first_name', (select split_part(btrim(coalesce(k.name, '')), ' ', 1)
                     from screening_v2.candidates k where k.id = p_candidate_id),
    'threads', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id,
               'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title)
                               from screening_v2.ashby_application_links l
                               join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
                               left join screening_v2.roles ro on ro.id = m.role_id
                              where l.id = t.application_link_id),
               'lane', t.lane,
               'state', screening_v2.whatsapp_thread_state(t.id),
               'needs_team', t.needs_team,
               'messages', coalesce((
                 select jsonb_agg(x.item order by x.at, x.ord) from (
                   select jsonb_build_object('id', wm.id, 'at', coalesce(wm.sent_at, wm.created_at),
                                             'from', 'christy',
                                             'kind', case when wm.purpose = 'reply' then 'text' else 'template' end,
                                             'code', case when wm.purpose = 'reply' then wm.reply_code else t.lane end,
                                             'text', (select cm.body from screening_v2.whatsapp_chat_messages cm
                                                       where cm.id = wm.chat_message_id),
                                             'status', wm.status) as item,
                          coalesce(wm.sent_at, wm.created_at) as at, 0 as ord
                     from screening_v2.whatsapp_messages wm
                    where wm.thread_id = t.id and wm.status <> 'skipped'
                   union all
                   select jsonb_build_object('id', cm.id, 'at', cm.created_at, 'from', 'candidate',
                                             'kind', cm.kind, 'code', null, 'text', cm.body, 'status', null),
                          cm.created_at, 1
                     from screening_v2.whatsapp_chat_messages cm
                    where cm.thread_id = t.id and cm.direction = 'in') x), '[]'::jsonb))
             order by t.created_at, t.id)
        from screening_v2.whatsapp_threads t
       where t.candidate_id = p_candidate_id), '[]'::jsonb));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8d. Erasure: an erased person's threads (and everything under them) go at once, as 0208 does for
-- its test passes. The do-not-call row in phone_suppressions is kept, as today.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_on_erased_link()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  delete from screening_v2.whatsapp_threads where application_link_id = new.application_link_id;
  return null;
end;
$$;

create or replace trigger trg_whatsapp_threads_erased
  after insert on screening_v2.ashby_erased_application_links
  for each row execute function screening_v2.whatsapp_on_erased_link();

-- 0214 said call_now_at is never read by phone_due_row_dialable or admit_phone_attempt; the WhatsApp
-- gate now reads it there (an honoured stamp skips the warm 10-minute wait).
comment on column screening_v2.phone_engagements.call_now_at is
  'Call now (0214): when a Call now request last stamped this cycle as ready to dial. Honoured by '
  'list_phone_call_now_due for 30 minutes while its partner request is open and unanswered. 0216: '
  'the WhatsApp gate (inside phone_due_row_dialable and admission) honours the same stamp, so Call '
  'now skips the warm 10-minute wait; never a cold lead without a Yes.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: every function here is service_role only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

comment on function screening_v2.phone_whatsapp_gate(uuid, text, timestamptz) is
  '0216 WhatsApp: may this cycle be dialled under the WhatsApp rule. ok while WhatsApp was never on. '
  'Cold: a Yes, a dial already in the cycle, or cold WhatsApp not in force. Warm: never held because a '
  'message could not go. Read-only. Service-role-only.';

notify pgrst, 'reload schema';
