-- 0222_whatsapp_lexy.sql
--
-- LEXY ON WHATSAPP (M052, owner 2026-12-17): "for both the ai screening and ai interview we are gonna
-- need an llm whatsapp bot for the both pipelines as the prioer step of the automatic call and to send
-- booking link. it has to be fully a whatsapp conversational bot." Christy's half is 0216 / 0217
-- (M050). This adds Lexy's half on the SAME number, webhook and outbox: a third lane `lexy`. The
-- first message is the owner's Legal-approved template with a URL button to the public /book page;
-- after that the chat is a model conversation where code makes every decision and code inserts the
-- link. Everything here ships OFF: lexy_manual_on and lexy_auto_on are false.
--
-- KEY CHOICE. A Lexy thread is a whatsapp_threads row with lane 'lexy' whose application_link_id holds
-- the id of its whatsapp_lexy_invites row (a fresh uuid, never a link id). Every 0216 read "by link"
-- (the gate, the planner, the Ashby facts, the cold rule, reconcile steps 3 and 5) therefore never sees
-- a Lexy thread; every read "by number" (inbound routing, the line-wide STOP, the opted-out check)
-- does. No phone function is touched.
--
-- WHAT IT ADDS:
--   §1 constraint widenings (0152 pattern): lane lexy; purposes lexy_invite, lexy_reminder; the
--      first-message rule; audit switch names; one first Lexy message per number per IST day.
--   §2 columns on whatsapp_control (Lexy switches, the auto baseline, the burst hold, test digests).
--   §3 tables: whatsapp_lexy_invites (one per Ashby application), whatsapp_answers (approved answers
--      staff edit), whatsapp_open_questions (questions the bot could not answer; no text column),
--      whatsapp_staff_events (audit, codes only), whatsapp_lexy_job_plans (job -> Ashby plan, for the
--      "Lexy cannot see R1 for this job" list).
--   §4 constants: reminder 48 h, expiry 120 h, request 3 IST days, burst 50 in 10 minutes.
--   §5 Lexy functions: request, check, plan, send check, settle, apply action, chat claim and settle,
--      reconcile, the Ashby stage nudge, the auto worker's claim and settle, switches, answers, reads.
--   §6 four 0216 functions re-declared byte for byte plus hunks marked `-- ▼ 0222 lexy <tag>` /
--      `-- ▲ 0222 lexy <tag>` (whatsapp-lexy-migration.test.ts strips them back to 0216):
--        whatsapp_apply_action (dispatch a non-STOP action on a Lexy thread to Lexy's own code),
--        whatsapp_record_inbound (several threads on one number: the one open thread takes the reply,
--          only when one of them is Lexy's),
--        whatsapp_claim (a Lexy first message is re-checked and claimed by Lexy's rules),
--        whatsapp_settle (a Lexy first message is settled by Lexy's rules; never re-queued when
--          unknown, F11).
--   §7 erasure: an erased link's Lexy threads and invites go at once.
--
-- NEVER ON = TODAY. Nothing here writes a candidate, phone or Ashby row at apply time. With both Lexy
-- switches off and no test digest, no invite can be created, planned or sent; the four hunks act only
-- on lane 'lexy' rows (none exist) or where 0216 would already have answered `ambiguous` for a number
-- that has a Lexy thread. whatsapp_assert.sql (Christy) runs unchanged after this file.
--
-- DEPLOY: additive. New tables, new nullable or constant-default columns, constraint swaps validated in
-- place, function declarations. No custom SET clause (the migration role is not a superuser). Forward
-- only, re-runnable. ROLLBACK: both Lexy switches off and no test digest: nothing is sent. To take it
-- out entirely, a forward migration re-declares the four functions from 0216 (each is this file's body
-- with its hunks stripped, which whatsapp-lexy-migration.test.ts pins) and drops the new objects.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Constraint widenings.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_threads drop constraint if exists chk_whatsapp_threads_lane;
alter table screening_v2.whatsapp_threads
  add constraint chk_whatsapp_threads_lane check (lane in ('warm', 'cold', 'lexy')) not valid;
alter table screening_v2.whatsapp_threads validate constraint chk_whatsapp_threads_lane;

alter table screening_v2.whatsapp_messages drop constraint if exists chk_whatsapp_messages_purpose;
alter table screening_v2.whatsapp_messages
  add constraint chk_whatsapp_messages_purpose
  check (purpose in ('warm_notice', 'cold_question', 'reply', 'lexy_invite', 'lexy_reminder')) not valid;
alter table screening_v2.whatsapp_messages validate constraint chk_whatsapp_messages_purpose;

alter table screening_v2.whatsapp_messages drop constraint if exists chk_whatsapp_messages_first;
alter table screening_v2.whatsapp_messages
  add constraint chk_whatsapp_messages_first check (
    purpose = 'reply'
    or (purpose in ('lexy_invite', 'lexy_reminder') and engagement_id is null and reply_code is null)
    or (engagement_id is not null and cycle_number is not null and reply_code is null)) not valid;
alter table screening_v2.whatsapp_messages validate constraint chk_whatsapp_messages_first;

alter table screening_v2.whatsapp_control_events drop constraint if exists chk_whatsapp_control_events_switch;
alter table screening_v2.whatsapp_control_events
  add constraint chk_whatsapp_control_events_switch check (switch_name in (
    'warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'lexy_test_numbers')) not valid;
alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;

-- At most one first Lexy message per number per IST day (Lexy's planner also skips a number that has
-- any live first message today, Christy's included).
create unique index if not exists uq_whatsapp_messages_lexy_person_day
  on screening_v2.whatsapp_messages (recipient_sha256, ist_date)
  where purpose in ('lexy_invite', 'lexy_reminder')
    and status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Columns.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.whatsapp_control
  add column if not exists lexy_manual_on        boolean not null default false,
  add column if not exists lexy_auto_on          boolean not null default false,
  add column if not exists lexy_auto_on_at       timestamptz null,
  add column if not exists lexy_auto_held_at     timestamptz null,
  add column if not exists lexy_auto_held_reason text null,
  add column if not exists lexy_test_digests     text[] not null default '{}',
  add column if not exists lexy_ever_on_at       timestamptz null;

alter table screening_v2.whatsapp_control drop constraint if exists chk_whatsapp_control_lexy;
alter table screening_v2.whatsapp_control
  add constraint chk_whatsapp_control_lexy check (
    cardinality(lexy_test_digests) <= 10
    and (lexy_auto_held_reason is null or lexy_auto_held_reason ~ '^[a-z0-9_]{1,48}$')
    and ((lexy_auto_held_at is null) = (lexy_auto_held_reason is null))) not valid;
alter table screening_v2.whatsapp_control validate constraint chk_whatsapp_control_lexy;

comment on column screening_v2.whatsapp_threads.application_link_id is
  '0216: the application link of a Christy thread (warm, cold). 0222: for lane lexy, the id of its '
  'whatsapp_lexy_invites row (never a link id), so no 0216 read by link ever sees a Lexy thread.';
comment on column screening_v2.whatsapp_control.lexy_auto_on_at is
  '0222 Lexy auto baseline: stamped each time auto goes on; only R1 entries after it are invited.';
comment on column screening_v2.whatsapp_control.lexy_test_digests is
  '0222 Lexy test mode: sha256 digests (never numbers) of at most 10 numbers that may be invited while '
  'the Lexy switches are off.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Tables.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A link, an email address or a phone number (10 digits, single spaces or dashes allowed between them)
-- in a text staff approve. "10000 - 20000" and "2024-2025" are not phone numbers here.
create or replace function screening_v2.whatsapp_text_has_contact(p_text text)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(p_text, '') ~* '(https?://|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|([0-9][ -]?){9}[0-9])';
$$;

create table if not exists screening_v2.whatsapp_lexy_invites (
  id                   uuid primary key default gen_random_uuid(),
  ashby_application_id text not null,
  application_link_id  uuid null,
  candidate_id         uuid null,
  thread_id            uuid null references screening_v2.whatsapp_threads(id) on delete cascade,
  source               text not null,
  requested_by         uuid null,
  requested_at         timestamptz not null,
  job_title            text null,
  job_mapping_id       uuid null,
  stage_entered_at     timestamptz null,
  auto_baseline_at     timestamptz null,
  auto_attempts        integer not null default 0,
  auto_next_at         timestamptz null,
  auto_lease_until     timestamptz null,
  invite_sent_at       timestamptz null,
  reminder_sent_at     timestamptz null,
  link_sent_at         timestamptz null,
  booked_at            timestamptz null,
  booking_checked_at   timestamptz null,
  declined_at          timestamptz null,
  refused_code         text null,
  closed_reason        text null,
  closed_at            timestamptz null,
  again_at             timestamptz null,
  chat_pending_at      timestamptz null,
  chat_lease_until     timestamptz null,
  chat_day             date null,
  chat_turns_day       integer not null default 0,
  chat_turns_total     integer not null default 0,
  chat_limited_day     date null,
  christy_wait_at      timestamptz null,
  version              integer not null default 1,
  created_at           timestamptz not null,
  updated_at           timestamptz not null,
  constraint uq_whatsapp_lexy_invites_application unique (ashby_application_id),
  constraint uq_whatsapp_lexy_invites_thread unique (thread_id),
  constraint chk_whatsapp_lexy_invites_application check (
    ashby_application_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint chk_whatsapp_lexy_invites_source check (source in ('manual', 'bulk', 'auto_r1')),
  constraint chk_whatsapp_lexy_invites_title check (job_title is null or length(job_title) <= 200),
  constraint chk_whatsapp_lexy_invites_refused check (refused_code is null or refused_code ~ '^[a-z0-9_]{1,48}$'),
  constraint chk_whatsapp_lexy_invites_closed check (
    (closed_reason is null) = (closed_at is null)
    and (closed_reason is null or closed_reason in ('booked', 'interviewed', 'not_interested', 'stopped',
         'expired', 'refused', 'undeliverable', 'application_closed'))
    and (closed_reason is distinct from 'refused' or refused_code is not null)),
  constraint chk_whatsapp_lexy_invites_thread check (thread_id is null or (application_link_id is not null
    and candidate_id is not null)),
  constraint chk_whatsapp_lexy_invites_counts check (
    chat_turns_day >= 0 and chat_turns_total >= 0 and auto_attempts between 0 and 100 and version >= 1)
);
create index if not exists idx_whatsapp_lexy_invites_open
  on screening_v2.whatsapp_lexy_invites (booking_checked_at nulls first) where closed_at is null;
create index if not exists idx_whatsapp_lexy_invites_candidate
  on screening_v2.whatsapp_lexy_invites (candidate_id);
create index if not exists idx_whatsapp_lexy_invites_chat
  on screening_v2.whatsapp_lexy_invites (chat_pending_at) where chat_pending_at is not null;
create index if not exists idx_whatsapp_lexy_invites_link
  on screening_v2.whatsapp_lexy_invites (application_link_id);
create index if not exists idx_whatsapp_lexy_invites_auto
  on screening_v2.whatsapp_lexy_invites (created_at) where source = 'auto_r1';

create table if not exists screening_v2.whatsapp_answers (
  id             uuid primary key default gen_random_uuid(),
  bot            text not null,
  job_mapping_id uuid null,
  question       text not null,
  answer         text not null,
  status         text not null default 'active',
  version        integer not null default 1,
  created_by     uuid null,
  updated_by     uuid null,
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  constraint chk_whatsapp_answers_bot check (bot in ('lexy', 'christy', 'both')),
  constraint chk_whatsapp_answers_status check (status in ('active', 'archived')),
  constraint chk_whatsapp_answers_question check (char_length(btrim(question)) between 1 and 300),
  constraint chk_whatsapp_answers_answer check (char_length(btrim(answer)) between 1 and 600),
  constraint chk_whatsapp_answers_no_contact check (
    not screening_v2.whatsapp_text_has_contact(question) and not screening_v2.whatsapp_text_has_contact(answer)),
  constraint chk_whatsapp_answers_version check (version >= 1)
);

create table if not exists screening_v2.whatsapp_open_questions (
  id                 uuid primary key default gen_random_uuid(),
  thread_id          uuid not null references screening_v2.whatsapp_threads(id) on delete cascade,
  chat_message_id    uuid null,
  bot                text not null,
  job_mapping_id     uuid null,
  topic              text not null,
  created_at         timestamptz not null,
  resolved_answer_id uuid null,
  resolved_at        timestamptz null,
  resolved_by        uuid null,
  resolution         text null,
  constraint chk_whatsapp_open_questions_bot check (bot in ('lexy', 'christy')),
  constraint chk_whatsapp_open_questions_topic check (topic in (
    'salary', 'location', 'work_hours', 'job_details', 'company', 'interview', 'booking', 'process', 'other')),
  constraint chk_whatsapp_open_questions_resolved check (
    (resolved_at is null) = (resolution is null)
    and (resolution is null or resolution in ('dismissed', 'answered'))
    and (resolution is distinct from 'answered' or resolved_answer_id is not null))
);
create index if not exists idx_whatsapp_open_questions_open
  on screening_v2.whatsapp_open_questions (created_at) where resolved_at is null;
create index if not exists idx_whatsapp_open_questions_thread
  on screening_v2.whatsapp_open_questions (thread_id);

create table if not exists screening_v2.whatsapp_staff_events (
  id        uuid primary key default gen_random_uuid(),
  at        timestamptz not null,
  actor_id  uuid null,
  action    text not null,
  invite_id uuid null,
  answer_id uuid null,
  thread_id   uuid null,
  question_id uuid null,
  count     integer null,
  constraint chk_whatsapp_staff_events_action check (action in (
    'invite', 'invite_bulk', 'invite_again', 'invite_stop', 'answer_add', 'answer_edit', 'answer_archive',
    'question_dismiss', 'question_answered', 'test_number_add', 'test_number_clear', 'conversation_done')),
  constraint chk_whatsapp_staff_events_count check (count is null or count between 0 and 1000)
);
create index if not exists idx_whatsapp_staff_events_at on screening_v2.whatsapp_staff_events (at);

create table if not exists screening_v2.whatsapp_lexy_job_plans (
  external_job_id   text primary key,
  interview_plan_id text null,
  read_at           timestamptz not null,
  constraint chk_whatsapp_lexy_job_plans_job check (external_job_id ~ '^[A-Za-z0-9_.:-]+$' and length(external_job_id) <= 256),
  constraint chk_whatsapp_lexy_job_plans_plan check (
    interview_plan_id is null or (interview_plan_id ~ '^[A-Za-z0-9_.:-]+$' and length(interview_plan_id) <= 256))
);

comment on table screening_v2.whatsapp_lexy_invites is
  '0222 Lexy on WhatsApp: one invite per Ashby application, whichever trigger fires first (manual, '
  'bulk, auto_r1). Its thread is a whatsapp_threads row with lane lexy whose application_link_id is '
  'this row''s id. Timestamps and codes only; no text, no number.';
comment on table screening_v2.whatsapp_answers is
  '0222: approved answers staff edit in HIKU; the only text the bots may use beyond the repo facts and '
  'the job description. No URL, email or phone number (checked here and in the API).';
comment on table screening_v2.whatsapp_open_questions is
  '0222: questions a bot could not answer. No text column: the words stay in whatsapp_chat_messages.';
comment on table screening_v2.whatsapp_staff_events is
  '0222: audit of staff WhatsApp actions: codes, counts and the object ids (invite, thread, question, '
  'answer). No text, no number.';
comment on table screening_v2.whatsapp_lexy_job_plans is
  '0222: the Ashby interview plan of each mapped job, noted by the stage catalogue refresh, so HIKU can '
  'list the jobs whose plan has no stage labelled R1.';

do $$
declare t text;
begin
  foreach t in array array['whatsapp_lexy_invites', 'whatsapp_answers', 'whatsapp_open_questions',
                           'whatsapp_staff_events', 'whatsapp_lexy_job_plans'] loop
    execute format('alter table screening_v2.%I enable row level security', t);
    execute format('revoke all on screening_v2.%I from public, anon, authenticated', t);
    execute format('grant all privileges on screening_v2.%I to service_role', t);
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. Constants (W17 style: in SQL, not settings).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_lexy_reminder_hours()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 48 $$;
create or replace function screening_v2.whatsapp_lexy_expire_hours()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 120 $$;
create or replace function screening_v2.whatsapp_lexy_request_days()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 3 $$;
create or replace function screening_v2.whatsapp_lexy_auto_burst()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 50 $$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5a. Small helpers.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Lexy sends first messages 09:00 to 20:00 IST only.
create or replace function screening_v2.whatsapp_lexy_window_open(p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_now >= screening_v2.whatsapp_ist_at(p_now, 0, time '09:00')
     and p_now < screening_v2.whatsapp_ist_at(p_now, 0, time '20:00');
$$;

-- Every Ashby candidate id of the person: the candidate's own links and the links of every candidate
-- with the same mobile number (duplicates, another application of the same person). At most 200.
create or replace function screening_v2.whatsapp_lexy_person_ids(p_candidate_id uuid)
returns text[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(array(
    select distinct lower(l.external_candidate_id)
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       and l.external_candidate_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       and (l.candidate_id = p_candidate_id
            or l.candidate_id in (select k2.id from screening_v2.candidates k1
                                    join screening_v2.candidates k2 on k2.phone_e164 = k1.phone_e164
                                   where k1.id = p_candidate_id and k1.phone_e164 is not null))
     limit 200), '{}'::text[]);
$$;

-- The /book person gate (0154) for a candidate: eligible | dsar_hold | candidate_ineligible |
-- already_booked | r1_completed.
create or replace function screening_v2.whatsapp_lexy_person_code(p_candidate_id uuid, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids text[];
  v_ans jsonb;
begin
  if p_candidate_id is null then
    return 'eligible';
  end if;
  v_ids := screening_v2.whatsapp_lexy_person_ids(p_candidate_id);
  if cardinality(v_ids) = 0 then
    return 'eligible';
  end if;
  v_ans := screening_v2.r1_meet_public_person_state(v_ids, p_now);
  return case when v_ans ->> 'status' = 'refused' then v_ans ->> 'code' else 'eligible' end;
end;
$$;

-- The job title as the candidate sees it (the 0216 rule), at most 200 characters.
create or replace function screening_v2.whatsapp_lexy_link_title(p_link_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select left(coalesce(nullif(btrim(m.label), ''), ro.title), 200)
    from screening_v2.ashby_application_links l
    join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
    left join screening_v2.roles ro on ro.id = m.role_id
   where l.id = p_link_id;
$$;

-- Christy is busy with this person (fix round, minor 2, F6; narrowed by the re-check, N1). Lexy then
-- WAITS: the invite stays requested and is re-checked by every plan until it goes out, or after 3 IST
-- days it closes refused `not_sent_christy_busy` (reconcile step 7). Busy means:
--   (a) an engagement of the candidate, or of any candidate with the same mobile (another application of
--       the same person), that is live (dialing, in_call, reconnecting), or that the dialler will really
--       dial: eligible, scheduled or awaiting_retry AND the due read's own row conditions hold
--       (phone_due_row_dialable, the WhatsApp gate aside: Christy's own question is (b)) at its next due
--       time or the IST day after it (two dials a day); a cycle on a paused job, with its budget spent,
--       suppressed or never dialable does not hold Lexy;
--   (b) a Christy question or confirmation on the number that is open and younger than 48 hours: a
--       pending confirmation, or a cold question queued, sending, or sent and not answered.
-- (An Ashby move to R1 does not end a Christy cycle by itself; see fix-notes-a.md, F6.)
create or replace function screening_v2.whatsapp_lexy_christy_busy(p_candidate_id uuid, p_digest text, p_now timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  r    record;
  v_at timestamptz;
begin
  -- plpgsql (not sql): whatsapp_dialable_ungated is 0216's; the order of declaration does not matter here.
  for r in
    select e.id, e.state, e.next_eligible_at
      from screening_v2.phone_engagements e
     where e.terminal_at is null
       and (e.candidate_id = p_candidate_id
            or e.candidate_id in (select k2.id from screening_v2.candidates k1
                                    join screening_v2.candidates k2 on k2.phone_e164 = k1.phone_e164
                                   where k1.id = p_candidate_id and k1.phone_e164 is not null))
     order by e.updated_at desc, e.id
     limit 20
  loop
    if r.state in ('dialing', 'in_call', 'reconnecting') then
      return true;
    end if;
    if r.state in ('eligible', 'scheduled', 'awaiting_retry') then
      v_at := greatest(p_now, coalesce(r.next_eligible_at, p_now));
      if r.state = 'scheduled' then
        v_at := greatest(v_at, coalesce((select min(a.starts_at) from screening_v2.phone_appointments a
                                          where a.engagement_id = r.id and a.status in ('scheduled', 'confirmed')), v_at));
      end if;
      if screening_v2.whatsapp_dialable_ungated(r.id, v_at)
         or screening_v2.whatsapp_dialable_ungated(r.id, v_at + interval '1 day') then
        return true;
      end if;
    end if;
  end loop;
  return p_digest is not null and exists (
    select 1 from screening_v2.whatsapp_threads t
     where t.recipient_sha256 = p_digest and t.lane in ('warm', 'cold') and t.opted_out_at is null
       and ((t.pending_confirm is not null and t.pending_confirm_at > p_now - interval '48 hours')
            or (t.lane = 'cold' and t.answer is null and t.closed_reason is null
                and (t.question_sent_at > p_now - interval '48 hours'
                     or exists (select 1 from screening_v2.whatsapp_messages m
                                 where m.thread_id = t.id and m.purpose = 'cold_question'
                                   and m.status in ('queued', 'sending')
                                   and m.created_at > p_now - interval '48 hours')))));
end;
$$;

-- One person at a time (fix round, minor 1): the check "an open invite for the same candidate or
-- number" and the insert after it run under a transaction advisory lock on the person's number digest
-- (the candidate id when there is no usable number), so two machines handling two applications of one
-- person cannot both pass the check.
create or replace function screening_v2.whatsapp_lexy_person_key(p_link_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select coalesce(case when k.phone_e164 ~ '^\+91[6-9][0-9]{9}$' then screening_v2.sha256_hex(k.phone_e164) end,
                                   k.id::text, p_link_id::text)
                     from screening_v2.ashby_application_links l
                     left join screening_v2.candidates k on k.id = l.candidate_id
                    where l.id = p_link_id), p_link_id::text);
$$;

create or replace function screening_v2.whatsapp_lexy_lock_person(p_link_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  perform pg_advisory_xact_lock(hashtext('wa_lexy_person'), hashtext(screening_v2.whatsapp_lexy_person_key(p_link_id)));
end;
$$;

-- The refusal a Lexy invite gets now for this link, or null. p_source: manual | bulk | auto_r1.
-- p_public_booking_on null = not checked here (the claim; the planner checked it). p_self: the invite
-- being checked, left out of invite_exists. Read only.
create or replace function screening_v2.whatsapp_lexy_refusal(
  p_link_id uuid, p_source text, p_public_booking_on boolean, p_self uuid, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl    screening_v2.whatsapp_control%rowtype;
  v_link   screening_v2.ashby_application_links%rowtype;
  v_cand   screening_v2.candidates%rowtype;
  v_digest text;
  v_test   boolean := false;
  v_code   text;
begin
  select * into v_link from screening_v2.ashby_application_links where id = p_link_id and provider = 'ashby';
  if v_link.id is null or v_link.candidate_id is null then
    return 'not_found';
  end if;
  select * into v_cand from screening_v2.candidates where id = v_link.candidate_id;
  if v_cand.id is null then
    return 'not_found';
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if v_cand.phone_e164 is not null and v_cand.phone_e164 ~ '^\+91[6-9][0-9]{9}$' then
    v_digest := screening_v2.sha256_hex(v_cand.phone_e164);
    v_test := v_digest = any (coalesce(v_ctl.lexy_test_digests, '{}'::text[]));
  end if;
  if not v_test and not (case when p_source = 'auto_r1' then coalesce(v_ctl.lexy_auto_on, false)
                              else coalesce(v_ctl.lexy_manual_on, false) end) then
    return 'lexy_off';
  end if;
  if v_ctl.paused_at is not null then
    return 'paused';
  end if;
  if p_public_booking_on is not null and not p_public_booking_on then
    return 'public_booking_off';
  end if;
  if v_digest is null then
    return 'no_mobile';
  end if;
  if exists (select 1 from screening_v2.whatsapp_threads t
              where t.recipient_sha256 = v_digest and t.opted_out_at is not null) then
    return 'opted_out';
  end if;
  if exists (select 1 from screening_v2.phone_suppressions s
              where s.phone_sha256 = v_digest or s.candidate_id = v_cand.id) then
    return 'do_not_call';
  end if;
  v_code := screening_v2.whatsapp_lexy_person_code(v_cand.id, p_now);
  if v_code <> 'eligible' then
    return v_code;
  end if;
  if v_link.terminal_state is not null then
    return 'application_closed';
  end if;
  if not exists (
    select 1 from screening_v2.ashby_job_mappings m
     where m.id = v_link.job_mapping_id
       and ((m.status = 'enabled' and m.archived_at is null)
            or exists (select 1 from screening_v2.ashby_job_mappings m2
                        where m2.provider = m.provider and m2.external_job_id = m.external_job_id
                          and m2.status = 'enabled' and m2.archived_at is null))) then
    return 'job_not_mapped';
  end if;
  if exists (select 1 from screening_v2.whatsapp_lexy_invites i
               left join screening_v2.whatsapp_threads t on t.id = i.thread_id
              where i.closed_at is null and i.id is distinct from p_self
                and (i.candidate_id = v_cand.id or t.recipient_sha256 = v_digest
                     or lower(i.ashby_application_id) = lower(v_link.external_application_id))) then
    return 'invite_exists';
  end if;
  -- Last: a passing state (the invite waits), never a refusal for good (F6).
  if screening_v2.whatsapp_lexy_christy_busy(v_cand.id, v_digest, p_now) then
    return 'christy_in_progress';
  end if;
  return null;
end;
$$;

-- What a refusal does to an open invite: a person-state answer closes it with its own reason; a
-- passing state (switch off, paused, public booking off, Christy busy) leaves it open (Christy busy
-- also marks it waiting); anything else closes it `refused` with the code.
create or replace function screening_v2.whatsapp_lexy_close_for(p_invite_id uuid, p_code text, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_code is null or p_code in ('lexy_off', 'paused', 'public_booking_off', 'window', 'expired',
                                  'christy_in_progress') then
    if p_code = 'christy_in_progress' then
      update screening_v2.whatsapp_lexy_invites set christy_wait_at = p_now, updated_at = p_now
       where id = p_invite_id and closed_at is null and invite_sent_at is null;
    end if;
    return;
  end if;
  update screening_v2.whatsapp_lexy_invites
     set closed_reason = case p_code when 'already_booked' then 'booked'
                                     when 'r1_completed' then 'interviewed'
                                     when 'application_closed' then 'application_closed'
                                     when 'opted_out' then 'stopped'
                                     else 'refused' end,
         refused_code = case when p_code in ('already_booked', 'r1_completed', 'application_closed', 'opted_out')
                             then refused_code else p_code end,
         booked_at = case when p_code = 'already_booked' then coalesce(booked_at, p_now) else booked_at end,
         closed_at = p_now, version = version + 1, updated_at = p_now
   where id = p_invite_id and closed_at is null;
end;
$$;

-- Create the Lexy thread of an invite whose link and candidate are known. Answers the thread id.
create or replace function screening_v2.whatsapp_lexy_open_thread(p_invite_id uuid, p_now timestamptz)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_inv screening_v2.whatsapp_lexy_invites%rowtype;
  v_ph  text;
  v_thr uuid;
begin
  select * into v_inv from screening_v2.whatsapp_lexy_invites where id = p_invite_id for update;
  if v_inv.id is null or v_inv.candidate_id is null or v_inv.application_link_id is null then
    return null;
  end if;
  if v_inv.thread_id is not null then
    return v_inv.thread_id;
  end if;
  select k.phone_e164 into v_ph from screening_v2.candidates k where k.id = v_inv.candidate_id;
  if v_ph is null or v_ph !~ '^\+91[6-9][0-9]{9}$' then
    return null;
  end if;
  insert into screening_v2.whatsapp_threads
    (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
  values (v_inv.id, v_inv.candidate_id, 'lexy', screening_v2.sha256_hex(v_ph), p_now, p_now, p_now)
  on conflict (application_link_id) do update set updated_at = excluded.updated_at
  returning id into v_thr;
  update screening_v2.whatsapp_lexy_invites set thread_id = v_thr, updated_at = p_now where id = v_inv.id;
  return v_thr;
end;
$$;

-- The state of an invite, first match: stopped > interviewed > booked > not_interested > undeliverable
-- > application_closed > refused > expired > waiting_christy > talking > reminded > link_sent > invited
-- > requested. waiting_christy: not sent yet, Christy busy at the last request, plan or auto check (F6).
create or replace function screening_v2.whatsapp_lexy_state(p_invite_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when i.closed_reason = 'stopped' or t.opted_out_at is not null or t.closed_reason = 'whatsapp_opt_out' then 'stopped'
    when i.closed_reason in ('interviewed', 'booked', 'not_interested', 'undeliverable', 'application_closed',
                             'refused', 'expired') then i.closed_reason
    when i.invite_sent_at is null and i.christy_wait_at is not null then 'waiting_christy'
    when t.last_inbound_at > p_now - interval '24 hours' then 'talking'
    when i.reminder_sent_at is not null then 'reminded'
    when i.link_sent_at is not null then 'link_sent'
    when i.invite_sent_at is not null then 'invited'
    else 'requested' end
    from screening_v2.whatsapp_lexy_invites i
    left join screening_v2.whatsapp_threads t on t.id = i.thread_id
   where i.id = p_invite_id;
$$;

-- Lexy first messages of today's IST day in live statuses (the Christy plan gets the total less these).
create or replace function screening_v2.whatsapp_lexy_first_today(p_now timestamptz)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
   where m.ist_date = screening_v2.phone_ist_date(p_now)
     and m.purpose in ('lexy_invite', 'lexy_reminder')
     and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5b. Requests (manual, bulk) and the read-only check.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_lexy_check(
  p_application_link_id uuid, p_public_booking_on boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_app  text;
  v_code text;
begin
  if p_application_link_id is null or p_now is null or not isfinite(p_now) then
    return 'invalid_request';
  end if;
  select lower(l.external_application_id) into v_app
    from screening_v2.ashby_application_links l where l.id = p_application_link_id;
  if v_app is not null and exists (select 1 from screening_v2.whatsapp_lexy_invites i
                                    where i.ashby_application_id = v_app) then
    return 'invite_exists';
  end if;
  v_code := screening_v2.whatsapp_lexy_refusal(p_application_link_id, 'manual', coalesce(p_public_booking_on, false),
                                               null, p_now);
  -- Christy busy is no refusal: the request is accepted and waits (F6).
  return case when v_code = 'christy_in_progress' then null else v_code end;
end;
$$;

-- The one entry point for staff (and later Ashby): items [{application_link_id?, ashby_application_id?}],
-- 1..50. Answers one result per item: queued | exists | refused (+code).
create or replace function screening_v2.whatsapp_lexy_request(
  p_items             jsonb,
  p_source            text,
  p_actor             uuid,
  p_public_booking_on boolean,
  p_now               timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid  constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_item  jsonb;
  v_ref   text;
  v_link  screening_v2.ashby_application_links%rowtype;
  v_app   text;
  v_code  text;
  v_inv   uuid;
  v_out   jsonb := '[]'::jsonb;
  v_n     integer := 0;
  v_lock  integer;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) not between 1 and 50
     or p_source is null or p_source not in ('manual', 'bulk')
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- Every person of the request is locked first, in ONE order (the lock key's hash, then the key), so
  -- two bulk requests sharing people cannot deadlock (re-check N3). The per-item lock below then only
  -- re-enters a lock this transaction holds.
  for v_lock in
    select distinct hashtext(screening_v2.whatsapp_lexy_person_key(l.id))
      from jsonb_array_elements(p_items) e
      join screening_v2.ashby_application_links l
        on l.provider = 'ashby' and jsonb_typeof(e) = 'object'
       and (l.id::text = lower(e ->> 'application_link_id')
            or lower(l.external_application_id) = lower(e ->> 'ashby_application_id'))
     order by 1
  loop
    perform pg_advisory_xact_lock(hashtext('wa_lexy_person'), v_lock);
  end loop;
  for v_item in select * from jsonb_array_elements(p_items) loop
    v_link := null;
    v_ref := null;
    if jsonb_typeof(v_item) = 'object' and lower(coalesce(v_item ->> 'application_link_id', '')) ~ c_uuid then
      v_ref := lower(v_item ->> 'application_link_id');
      select * into v_link from screening_v2.ashby_application_links
       where id = v_ref::uuid and provider = 'ashby';
    elsif jsonb_typeof(v_item) = 'object' and lower(coalesce(v_item ->> 'ashby_application_id', '')) ~ c_uuid then
      v_ref := lower(v_item ->> 'ashby_application_id');
      select * into v_link from screening_v2.ashby_application_links
       where provider = 'ashby' and lower(external_application_id) = v_ref;
    end if;
    if v_ref is null then
      v_out := v_out || jsonb_build_array(jsonb_build_object('ref', null, 'result', 'refused', 'code', 'invalid_item'));
      continue;
    end if;
    v_app := lower(v_link.external_application_id);
    if v_link.id is null or v_app is null or v_app !~ c_uuid then
      v_out := v_out || jsonb_build_array(jsonb_build_object('ref', v_ref, 'result', 'refused', 'code', 'not_found'));
      continue;
    end if;
    -- One person at a time across machines (minor 1): the open-invite check and the insert below.
    perform screening_v2.whatsapp_lexy_lock_person(v_link.id);
    select i.id into v_inv from screening_v2.whatsapp_lexy_invites i where i.ashby_application_id = v_app;
    if v_inv is not null then
      v_out := v_out || jsonb_build_array(jsonb_build_object('ref', v_ref, 'result', 'exists', 'invite_id', v_inv));
      continue;
    end if;
    v_code := screening_v2.whatsapp_lexy_refusal(v_link.id, p_source, coalesce(p_public_booking_on, false), null, p_now);
    if v_code is not null and v_code <> 'christy_in_progress' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('ref', v_ref, 'result', 'refused', 'code', v_code));
      continue;
    end if;
    insert into screening_v2.whatsapp_lexy_invites
      (ashby_application_id, application_link_id, candidate_id, source, requested_by, requested_at,
       job_title, job_mapping_id, christy_wait_at, created_at, updated_at)
    values (v_app, v_link.id, v_link.candidate_id, p_source, p_actor, p_now,
            screening_v2.whatsapp_lexy_link_title(v_link.id), v_link.job_mapping_id,
            case when v_code = 'christy_in_progress' then p_now end, p_now, p_now)
    on conflict (ashby_application_id) do nothing
    returning id into v_inv;
    if v_inv is null then
      select i.id into v_inv from screening_v2.whatsapp_lexy_invites i where i.ashby_application_id = v_app;
      v_out := v_out || jsonb_build_array(jsonb_build_object('ref', v_ref, 'result', 'exists', 'invite_id', v_inv));
      continue;
    end if;
    perform screening_v2.whatsapp_lexy_open_thread(v_inv, p_now);
    v_n := v_n + 1;
    -- Audit with the object (minor 9): one row per invite.
    insert into screening_v2.whatsapp_staff_events (at, actor_id, action, invite_id, count)
    values (p_now, p_actor, case when p_source = 'bulk' then 'invite_bulk' else 'invite' end, v_inv, 1);
    -- Christy busy on the number: stored and waiting, planned when she is done (F6).
    v_out := v_out || jsonb_build_array(case when v_code = 'christy_in_progress'
      then jsonb_build_object('ref', v_ref, 'result', 'waiting', 'code', v_code, 'invite_id', v_inv)
      else jsonb_build_object('ref', v_ref, 'result', 'queued', 'invite_id', v_inv) end);
  end loop;
  if v_n = 0 then
    insert into screening_v2.whatsapp_staff_events (at, actor_id, action, count)
    values (p_now, p_actor, case when p_source = 'bulk' then 'invite_bulk' else 'invite' end, 0);
  end if;
  return jsonb_build_object('status', 'ok', 'items', v_out);
end;
$$;

-- "Invite again": only an expired invite, and only once. Reopens the row. (Nothing stores a refused
-- `daily_cap`: the planner only skips over the cap, so that branch was dead; minor 7.)
create or replace function screening_v2.whatsapp_lexy_invite_again(p_invite_id uuid, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_inv screening_v2.whatsapp_lexy_invites%rowtype;
begin
  if p_invite_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where id = p_invite_id for update;
  if v_inv.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_inv.again_at is not null then
    return jsonb_build_object('status', 'already_again');
  end if;
  if v_inv.closed_reason is distinct from 'expired' or v_inv.thread_id is null then
    return jsonb_build_object('status', 'not_allowed');
  end if;
  update screening_v2.whatsapp_lexy_invites
     set closed_reason = null, closed_at = null, refused_code = null, invite_sent_at = null,
         reminder_sent_at = null, link_sent_at = null, requested_at = p_now, again_at = p_now,
         requested_by = p_actor, version = version + 1, updated_at = p_now
   where id = v_inv.id;
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, invite_id, count)
  values (p_now, p_actor, 'invite_again', v_inv.id, 1);
  return jsonb_build_object('status', 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5c. The sender side: plan, claim check, settle.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Plan Lexy first messages (after Christy's plan, in the same tick). Under the control row lock (0216's
-- whatsapp_plan takes the same one). 09:00 to 20:00 IST. The total cap is shared by both bots; while a
-- Christy lane is on, Lexy leaves p_christy_reserve of it for Christy. Reminders first (only with
-- p_reminders_on: the reminder template is configured), then invites, manual and bulk before auto,
-- oldest request first (invites waiting for Christy after the rest). A number with any live first
-- message today (warm, cold or Lexy) is skipped; so is a person Christy is busy with (they wait).
create or replace function screening_v2.whatsapp_lexy_plan(
  p_now               timestamptz,
  p_total_cap         integer,
  p_christy_reserve   integer,
  p_lexy_cap          integer,
  p_limit             integer,
  p_public_booking_on boolean,
  p_reminders_on      boolean)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl      screening_v2.whatsapp_control%rowtype;
  v_today    date;
  v_total    integer := greatest(0, least(coalesce(p_total_cap, 200), 100000));
  v_reserve  integer := greatest(0, least(coalesce(p_christy_reserve, 100), 100000));
  v_lexy_cap integer := greatest(0, least(coalesce(p_lexy_cap, 100), 100000));
  v_lim      integer := greatest(1, least(coalesce(p_limit, 20), 200));
  v_all      integer;
  v_lexy     integer;
  v_left     integer;
  v_allowed  integer;
  v_rem_q    integer := 0;
  v_inv_q    integer := 0;
  v_rows     integer;
  v_skipped  jsonb := '{}'::jsonb;
  r          record;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if v_ctl.paused_at is not null then
    return jsonb_build_object('status', 'ok', 'paused', true, 'reminders_queued', 0, 'invites_queued', 0,
                              'allowed', 0, 'skipped', '{}'::jsonb);
  end if;
  if not coalesce(p_public_booking_on, false) or not screening_v2.whatsapp_lexy_window_open(p_now) then
    return jsonb_build_object('status', 'ok', 'paused', false, 'reminders_queued', 0, 'invites_queued', 0,
                              'allowed', 0, 'skipped', jsonb_build_object(
                                case when coalesce(p_public_booking_on, false) then 'window' else 'public_booking_off' end, 1));
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  select count(*), count(*) filter (where m.purpose in ('lexy_invite', 'lexy_reminder'))
    into v_all, v_lexy
    from screening_v2.whatsapp_messages m
   where m.ist_date = v_today
     and m.purpose in ('warm_notice', 'cold_question', 'lexy_invite', 'lexy_reminder')
     and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown');
  v_left := case when v_ctl.warm_on or v_ctl.cold_on or v_ctl.tests_on
                 then greatest(0, v_reserve - (v_all - v_lexy)) else 0 end;
  v_allowed := greatest(0, least(v_lexy_cap - v_lexy, v_total - v_all - v_left, v_lim));

  -- Only rows whose switch is on (or a test number) are scanned (minor 8: rows skipped for a switch that
  -- is off took the scan's slots and starved the auto invites). Invites waiting for Christy go after the
  -- others, so they cannot starve them either.
  for r in
    select i.id as invite_id, i.source, i.thread_id, i.candidate_id, t.recipient_sha256 as digest,
           'lexy_reminder' as purpose, 0 as prio, i.invite_sent_at as at, false as waiting
      from screening_v2.whatsapp_lexy_invites i
      join screening_v2.whatsapp_threads t on t.id = i.thread_id
     where coalesce(p_reminders_on, false)
       and i.closed_at is null
       and i.invite_sent_at is not null
       and i.reminder_sent_at is null
       and i.invite_sent_at <= p_now - make_interval(hours => screening_v2.whatsapp_lexy_reminder_hours())
       and i.invite_sent_at > p_now - make_interval(hours => screening_v2.whatsapp_lexy_expire_hours())
       and t.opted_out_at is null and t.closed_reason is null and t.pending_confirm is null
       and (t.recipient_sha256 = any (coalesce(v_ctl.lexy_test_digests, '{}'::text[]))
            or (i.source = 'auto_r1' and v_ctl.lexy_auto_on) or (i.source <> 'auto_r1' and v_ctl.lexy_manual_on))
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = t.id and m.purpose = 'lexy_reminder'
                          and (m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')
                               or m.ist_date = v_today))
    union all
    select i.id, i.source, i.thread_id, i.candidate_id, t.recipient_sha256, 'lexy_invite',
           case when i.source = 'auto_r1' then 2 else 1 end, i.requested_at, i.christy_wait_at is not null
      from screening_v2.whatsapp_lexy_invites i
      join screening_v2.whatsapp_threads t on t.id = i.thread_id
     where i.closed_at is null
       and i.invite_sent_at is null
       and t.opted_out_at is null and t.closed_reason is null
       and (t.recipient_sha256 = any (coalesce(v_ctl.lexy_test_digests, '{}'::text[]))
            or (i.source = 'auto_r1' and v_ctl.lexy_auto_on) or (i.source <> 'auto_r1' and v_ctl.lexy_manual_on))
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = t.id and m.purpose = 'lexy_invite' and m.created_at >= i.requested_at
                          and (m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')
                               or m.ist_date = v_today))
    order by 9, 7, 8, 1
    limit v_lim * 4
  loop
    if v_allowed <= 0 then
      v_skipped := v_skipped || jsonb_build_object('daily_cap', coalesce((v_skipped ->> 'daily_cap')::integer, 0) + 1);
      continue;
    end if;
    if exists (select 1 from screening_v2.whatsapp_messages m
                where m.recipient_sha256 = r.digest and m.ist_date = v_today
                  and m.purpose in ('warm_notice', 'cold_question', 'lexy_invite', 'lexy_reminder')
                  and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')) then
      v_skipped := v_skipped || jsonb_build_object('person_day', coalesce((v_skipped ->> 'person_day')::integer, 0) + 1);
      continue;
    end if;
    -- Christy busy with the person: wait, re-checked on every plan (F6).
    if screening_v2.whatsapp_lexy_christy_busy(r.candidate_id, r.digest, p_now) then
      if r.purpose = 'lexy_invite' then
        update screening_v2.whatsapp_lexy_invites set christy_wait_at = coalesce(christy_wait_at, p_now)
         where id = r.invite_id;
      end if;
      v_skipped := v_skipped || jsonb_build_object('christy_in_progress',
                                                   coalesce((v_skipped ->> 'christy_in_progress')::integer, 0) + 1);
      continue;
    end if;
    if r.purpose = 'lexy_invite' then
      -- Not waiting for Christy any more, whatever holds it next.
      update screening_v2.whatsapp_lexy_invites set christy_wait_at = null
       where id = r.invite_id and christy_wait_at is not null;
    end if;
    insert into screening_v2.whatsapp_messages
      (thread_id, purpose, status, recipient_sha256, ist_date, created_at, status_at)
    values (r.thread_id, r.purpose, 'queued', r.digest, v_today, p_now, p_now)
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    if v_rows = 1 then
      v_allowed := v_allowed - 1;
      if r.purpose = 'lexy_reminder' then
        v_rem_q := v_rem_q + 1;
      else
        v_inv_q := v_inv_q + 1;
        update screening_v2.whatsapp_lexy_invites set christy_wait_at = null
         where id = r.invite_id and christy_wait_at is not null;
      end if;
    end if;
  end loop;
  return jsonb_build_object('status', 'ok', 'paused', false, 'reminders_queued', v_rem_q,
                            'invites_queued', v_inv_q, 'allowed', v_allowed, 'skipped', v_skipped);
end;
$$;

-- The claim-time re-check of a Lexy first message (called by whatsapp_claim's 0222 hunk with the row
-- locked). Answers a refusal code or null. A refusal that says something about the invite closes it
-- (booked, interviewed, application closed, stopped, refused); a passing one leaves it open and the
-- planner tries again on another IST day.
create or replace function screening_v2.whatsapp_lexy_send_check(p_message_id uuid, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_m    screening_v2.whatsapp_messages%rowtype;
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_inv  screening_v2.whatsapp_lexy_invites%rowtype;
  v_ph   text;
  v_code text;
begin
  select * into v_m from screening_v2.whatsapp_messages where id = p_message_id;
  select * into v_thr from screening_v2.whatsapp_threads where id = v_m.thread_id;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = v_thr.id for update;
  if v_m.id is null or v_thr.id is null or v_inv.id is null then
    return 'not_found';
  end if;
  if v_inv.closed_at is not null then
    return 'invite_closed';
  end if;
  if v_m.purpose = 'lexy_invite' and v_inv.invite_sent_at is not null then
    return 'already_sent';
  end if;
  if v_m.purpose = 'lexy_reminder' and (v_inv.reminder_sent_at is not null or v_inv.invite_sent_at is null) then
    return 'not_needed';
  end if;
  if v_m.ist_date <> screening_v2.phone_ist_date(p_now) then
    return 'expired';
  end if;
  if not screening_v2.whatsapp_lexy_window_open(p_now) then
    return 'window';
  end if;
  if v_thr.opted_out_at is not null or v_thr.closed_reason is not null then
    perform screening_v2.whatsapp_lexy_close_for(v_inv.id, 'opted_out', p_now);
    return 'opted_out';
  end if;
  select k.phone_e164 into v_ph from screening_v2.candidates k where k.id = v_thr.candidate_id;
  if v_ph is null or screening_v2.sha256_hex(v_ph) <> v_m.recipient_sha256 then
    perform screening_v2.whatsapp_lexy_close_for(v_inv.id, 'number_changed', p_now);
    return 'number_changed';
  end if;
  v_code := screening_v2.whatsapp_lexy_refusal(v_inv.application_link_id, v_inv.source, null, v_inv.id, p_now);
  if v_code is not null then
    perform screening_v2.whatsapp_lexy_close_for(v_inv.id, v_code, p_now);
  end if;
  return v_code;
end;
$$;

-- The sender's item for a claimed Lexy first message: the 0216 keys plus invite_id and
-- ashby_application_id (for the Ashby pre-flight). The number and the name are for the one Meta call;
-- the API never stores or logs them.
create or replace function screening_v2.whatsapp_lexy_claim_item(p_message_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'message_id', m.id,
    'thread_id', m.thread_id,
    'purpose', m.purpose,
    'lane', t.lane,
    'reply_code', null,
    'phone_e164', k.phone_e164,
    'name', k.name,
    'job_title', i.job_title,
    'text', null,
    'invite_id', i.id,
    'ashby_application_id', i.ashby_application_id)
    from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
    join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id
    left join screening_v2.candidates k on k.id = t.candidate_id
   where m.id = p_message_id;
$$;

-- Settle a claimed Lexy first message (whatsapp_settle's 0222 hunk; same arguments, same answers).
-- sent / unknown: the invite (or reminder) counts as sent and is never sent again by itself (F11).
-- failed: recipient -> the invite is undeliverable; account -> the sender pauses itself (0216);
-- transient -> queued again up to 3 tries within 10 minutes, then meta_unavailable; anything else ->
-- failed, and the planner tries again on the next IST day.
create or replace function screening_v2.whatsapp_lexy_settle_first(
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
  v_code text;
begin
  select * into v_m from screening_v2.whatsapp_messages where id = p_message_id for update;
  if v_m.id is null or v_m.purpose not in ('lexy_invite', 'lexy_reminder') then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_m.status <> 'sending' then
    return jsonb_build_object('status', 'ignored', 'state', v_m.status);
  end if;
  if p_outcome in ('sent', 'unknown') then
    update screening_v2.whatsapp_messages
       set status = p_outcome, status_at = p_now,
           sent_at = case when p_outcome = 'sent' then p_now else sent_at end,
           provider_sha256 = case when p_outcome = 'sent' then p_provider_sha256 else provider_sha256 end,
           failure_code = case when p_outcome = 'unknown' then coalesce(p_failure_code, failure_code) else failure_code end
     where id = v_m.id;
    update screening_v2.whatsapp_threads
       set last_outbound_at = greatest(coalesce(last_outbound_at, p_now), p_now), last_activity_at = p_now,
           updated_at = p_now
     where id = v_m.thread_id;
    update screening_v2.whatsapp_lexy_invites
       set invite_sent_at = case when v_m.purpose = 'lexy_invite' then coalesce(invite_sent_at, p_now) else invite_sent_at end,
           reminder_sent_at = case when v_m.purpose = 'lexy_reminder' then coalesce(reminder_sent_at, p_now)
                                   else reminder_sent_at end,
           version = version + 1, updated_at = p_now
     where thread_id = v_m.thread_id;
    return jsonb_build_object('status', 'ok', 'state', p_outcome);
  end if;
  v_code := coalesce(p_failure_code, 'meta_error');
  if p_failure_kind = 'transient' then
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
  if p_failure_kind = 'recipient' then
    update screening_v2.whatsapp_lexy_invites
       set closed_reason = 'undeliverable', closed_at = p_now, version = version + 1, updated_at = p_now
     where thread_id = v_m.thread_id and closed_at is null;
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

-- The Ashby pre-flight said no (design 4.6): the sending message fails with the code and the invite
-- is closed refused.
create or replace function screening_v2.whatsapp_lexy_preflight_refuse(p_message_id uuid, p_code text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_m screening_v2.whatsapp_messages%rowtype;
begin
  if p_message_id is null or p_code is null or p_code !~ '^[a-z0-9_]{1,48}$' or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_m from screening_v2.whatsapp_messages where id = p_message_id for update;
  if v_m.id is null or v_m.purpose not in ('lexy_invite', 'lexy_reminder') then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_m.status <> 'sending' then
    return jsonb_build_object('status', 'ignored');
  end if;
  update screening_v2.whatsapp_messages set status = 'failed', failure_code = p_code, status_at = p_now
   where id = v_m.id;
  update screening_v2.whatsapp_lexy_invites
     set closed_reason = 'refused', refused_code = p_code, closed_at = p_now, version = version + 1, updated_at = p_now
   where thread_id = v_m.thread_id and closed_at is null;
  return jsonb_build_object('status', 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5d. What a reply on a Lexy thread does (code only, W9). Called by whatsapp_apply_action's 0222
-- hunk for every action but `stop` (a STOP runs 0216's line-wide code unchanged).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Booked or done, for an invite: booked | interviewed | not_booked.
create or replace function screening_v2.whatsapp_lexy_invite_status(p_invite_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case screening_v2.whatsapp_lexy_person_code(i.candidate_id, p_now)
           when 'already_booked' then 'booked'
           when 'r1_completed' then 'interviewed'
           else 'not_booked' end
    from screening_v2.whatsapp_lexy_invites i where i.id = p_invite_id;
$$;

-- p_action: yes | no | keep | later | tomorrow | stop_maybe | other | media | ambiguous.
-- While paused (W3): Not interested, the confirmations and the link still act and get their fixed
-- reply; anything else is kept with no reply. Answers a code.
-- Fix round: a BOOKED person's no gets how to cancel (lexy_cancel_how), never a confirmation; an
-- INTERVIEWED person's yes, keep or no is answered by the chat, or with the approved no-detail line
-- (lexy_unknown) when the chat is off, never "already booked" (F7, minor 3). A TYPED yes or "later"
-- sends the link only when none went in the last 6 hours, else it goes the "anything else" way (F8,
-- minor 4); the Keep button always sends it.
create or replace function screening_v2.whatsapp_lexy_apply_action(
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
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_inv    screening_v2.whatsapp_lexy_invites%rowtype;
  v_ctl    screening_v2.whatsapp_control%rowtype;
  v_today  date := screening_v2.phone_ist_date(p_now);
  v_status text;
  v_action text := p_action;
  v_chat   boolean;
  v_booked_now boolean := false;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = p_thread_id for update;
  if v_thr.id is null or v_inv.id is null then
    return 'no_thread';
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
  -- Wave 2: booked before writing anything (the window was closed, so no booked message): the first
  -- message after it gets the booked message once, first; then the message is answered as usual.
  if v_inv.closed_reason = 'booked'
     and not exists (select 1 from screening_v2.whatsapp_messages m
                      where m.thread_id = v_thr.id and m.purpose = 'reply' and m.reply_code = 'lexy_booked') then
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_booked', p_now - interval '1 millisecond');
    v_booked_now := true;
  end if;
  v_chat := coalesce(p_chat_enabled, false)
            and (v_ctl.lexy_manual_on or v_ctl.lexy_auto_on
                 or v_thr.recipient_sha256 = any (coalesce(v_ctl.lexy_test_digests, '{}'::text[])));
  if v_action in ('later', 'tomorrow') then
    v_action := case when v_action = 'later' then 'keep' else 'other' end;
  end if;

  if v_action = 'stop_maybe' then
    if screening_v2.whatsapp_lexy_confirm_open(v_thr.id, 'stop', p_now) then
      return 'confirm_open';   -- one STOP confirmation at a time (S5)
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = p_now where id = v_thr.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_confirm_stop', p_now);
    return 'stop_maybe';
  end if;

  -- An older message never overrides a newer decision (F10).
  if v_action in ('no', 'yes') and p_at is not null and v_inv.declined_at is not null and p_at < v_inv.declined_at then
    return 'stale';
  end if;

  if v_action in ('no', 'yes', 'keep') then
    -- Booked or interviewed: the live /book person gate, or what reconcile already recorded.
    v_status := screening_v2.whatsapp_lexy_invite_status(v_inv.id, p_now);
    if v_status = 'interviewed' or v_inv.closed_reason = 'interviewed' then
      v_status := 'interviewed';
    elsif v_status = 'booked' or v_inv.closed_reason = 'booked' then
      v_status := 'booked';
    end if;
    if v_status in ('booked', 'interviewed') then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    end if;
    if v_status = 'interviewed' then
      -- Never "already booked" after the interview: the chat answers, else the approved line.
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      if coalesce(p_paused, false) then
        return 'kept';
      end if;
      if v_chat and v_inv.chat_limited_day is distinct from v_today then
        update screening_v2.whatsapp_lexy_invites set chat_pending_at = p_now, updated_at = p_now where id = v_inv.id;
        return 'interviewed_chat';
      end if;
      if v_chat then
        return 'quiet';
      end if;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_unknown', p_now);
      return 'interviewed_unknown';
    end if;
    if v_status = 'booked' and v_action = 'no' then
      -- Booked and not interested: how to move, cancel or withdraw; nothing changes here.
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_cancel_how', p_now);
      return 'cancel_how';
    end if;
  end if;

  if v_action = 'no' then
    if p_source is distinct from 'button' then
      -- A typed "no" asks first (F6): nothing changes until the tap. One confirmation at a time (S5).
      if screening_v2.whatsapp_lexy_confirm_open(v_thr.id, 'no', p_now) then
        return 'confirm_open';
      end if;
      update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = p_now where id = v_thr.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_confirm_no', p_now);
      return 'confirm_no';
    end if;
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    update screening_v2.whatsapp_lexy_invites
       set declined_at = coalesce(p_at, p_now), closed_reason = 'not_interested', closed_at = p_now,
           refused_code = null, chat_pending_at = null, version = version + 1, updated_at = p_now
     where id = v_inv.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_not_interested', p_now);
    return 'no';
  end if;

  if v_action in ('yes', 'keep') then
    update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null where id = v_thr.id;
    if v_status = 'booked' then
      if not v_booked_now then
        perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_booked_info', p_now);
      end if;
      return 'booked_info';
    end if;
    if p_source is distinct from 'button'
       and (v_inv.link_sent_at > p_now - interval '6 hours' or screening_v2.whatsapp_lexy_link_recent(v_thr.id, p_now)) then
      -- "ok", "theek hai" after the link: not a request for it again; the chat answers (F8).
      v_action := 'other';
    else
      update screening_v2.whatsapp_lexy_invites set link_sent_at = p_now, updated_at = p_now where id = v_inv.id;
      perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_link', p_now);
      return 'link';
    end if;
  end if;

  -- Anything else.
  if v_action = 'ambiguous' then
    update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  end if;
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
  if v_action = 'other' and v_chat then
    if v_inv.chat_limited_day is not distinct from v_today then
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      return 'quiet';
    end if;
    update screening_v2.whatsapp_lexy_invites set chat_pending_at = p_now, updated_at = p_now where id = v_inv.id;
    return 'chat';
  end if;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);
  return 'fallback';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5e. Lexy's chat (the API runs it only with WHATSAPP_CHAT_ENABLED). The model writes words; code
-- decides. Limits (simulation round S8): 20 model turns per invite per IST day, 60 per invite,
-- p_daily_turns overall (shared with Christy in whatsapp_chat_usage). Over a limit: lexy_fallback once,
-- then quiet until the next day.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_lexy_chat_claim(p_now timestamptz, p_limit integer, p_daily_turns integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim     integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_cap     integer := greatest(0, least(coalesce(p_daily_turns, 300), 100000));
  v_today   date;
  v_used    integer;
  v_turns   integer;
  v_items   jsonb := '[]'::jsonb;
  v_hist    jsonb;
  v_answers jsonb;
  v_jd      text;
  v_thr     screening_v2.whatsapp_threads%rowtype;
  v_limited integer := 0;
  i         screening_v2.whatsapp_lexy_invites%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);
  insert into screening_v2.whatsapp_chat_usage (ist_date, turns) values (v_today, 0)
  on conflict (ist_date) do nothing;
  for i in
    select * from screening_v2.whatsapp_lexy_invites w
     where w.chat_pending_at is not null and (w.chat_lease_until is null or w.chat_lease_until < p_now)
     order by w.chat_pending_at, w.id
     limit v_lim
     for update skip locked
  loop
    select * into v_thr from screening_v2.whatsapp_threads where id = i.thread_id;
    if v_thr.id is null or v_thr.opted_out_at is not null then
      update screening_v2.whatsapp_lexy_invites set chat_pending_at = null, chat_lease_until = null where id = i.id;
      continue;
    end if;
    v_turns := case when i.chat_day is distinct from v_today then 0 else i.chat_turns_day end;
    select u.turns into v_used from screening_v2.whatsapp_chat_usage u where u.ist_date = v_today for update;
    if v_turns >= 20 or i.chat_turns_total >= 60 or v_used >= v_cap then
      if i.chat_limited_day is distinct from v_today then
        perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);
      end if;
      update screening_v2.whatsapp_lexy_invites
         set chat_pending_at = null, chat_lease_until = null, chat_limited_day = v_today,
             chat_day = v_today, chat_turns_day = v_turns
       where id = i.id;
      update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
      v_limited := v_limited + 1;
      continue;
    end if;
    update screening_v2.whatsapp_chat_usage set turns = turns + 1 where ist_date = v_today;
    update screening_v2.whatsapp_lexy_invites
       set chat_lease_until = p_now + interval '2 minutes', chat_day = v_today, chat_turns_day = v_turns + 1,
           chat_turns_total = chat_turns_total + 1
     where id = i.id;
    select left(coalesce(ro.jd, ''), 4000) into v_jd
      from screening_v2.ashby_job_mappings m
      left join screening_v2.roles ro on ro.id = m.role_id
     where m.id = i.job_mapping_id;
    -- Approved answers for Lexy and this job (or every job), newest first: at most 40 and 8,000 characters.
    select coalesce(jsonb_agg(jsonb_build_object('question', a.question, 'answer', a.answer) order by a.updated_at desc, a.id),
                    '[]'::jsonb)
      into v_answers
      from (select x.*, sum(char_length(x.question) + char_length(x.answer))
                          over (order by x.updated_at desc, x.id) as run
              from screening_v2.whatsapp_answers x
             where x.status = 'active' and x.bot in ('lexy', 'both')
               and (x.job_mapping_id is null or x.job_mapping_id = i.job_mapping_id)
             order by x.updated_at desc, x.id
             limit 40) a
     where a.run <= 8000;
    -- The last 10 messages, oldest first: the candidate's words and buttons, Lexy's chat words, Lexy's
    -- templates and fixed replies as codes (no name, m9).
    select coalesce(jsonb_agg(h.item order by h.at, h.ord), '[]'::jsonb) into v_hist
      from (
        select x.item, x.at, x.ord from (
          select jsonb_build_object('from', case when cm.direction = 'in' then 'candidate' else 'lexy' end,
                                    'kind', cm.kind, 'text', left(cm.body, 1000)) as item,
                 cm.created_at as at, 1 as ord
            from screening_v2.whatsapp_chat_messages cm where cm.thread_id = v_thr.id
          union all
          select jsonb_build_object('from', 'lexy',
                                    'kind', case when wm.purpose = 'reply' then 'reply' else 'template' end,
                                    'code', case when wm.purpose = 'reply' then wm.reply_code else wm.purpose end),
                 coalesce(wm.sent_at, wm.created_at), 0
            from screening_v2.whatsapp_messages wm
           where wm.thread_id = v_thr.id and wm.status in ('sent', 'delivered', 'read', 'unknown')
             and wm.chat_message_id is null
          order by 2 desc, 3 desc
          limit 10) x) h;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'thread_id', v_thr.id,
      'invite_id', i.id,
      'claimed_at', p_now,
      'job_title', i.job_title,
      'job_description', coalesce(v_jd, ''),
      'invite_status', screening_v2.whatsapp_lexy_invite_status(i.id, p_now),
      'approved_answers', v_answers,
      'chat', v_hist));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'limited', v_limited);
end;
$$;

-- Record a question the bot could not answer: the newest typed words of the candidate on the thread.
create or replace function screening_v2.whatsapp_open_question_add(p_thread_id uuid, p_topic text, p_now timestamptz)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_map uuid;
  v_id  uuid;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null or p_now is null then
    return null;
  end if;
  if v_thr.lane = 'lexy' then
    select i.job_mapping_id into v_map from screening_v2.whatsapp_lexy_invites i where i.thread_id = v_thr.id;
  else
    select l.job_mapping_id into v_map from screening_v2.ashby_application_links l where l.id = v_thr.application_link_id;
  end if;
  insert into screening_v2.whatsapp_open_questions (thread_id, chat_message_id, bot, job_mapping_id, topic, created_at)
  values (v_thr.id,
          (select cm.id from screening_v2.whatsapp_chat_messages cm
            where cm.thread_id = v_thr.id and cm.direction = 'in' and cm.kind = 'text'
            order by cm.created_at desc, cm.id desc limit 1),
          case when v_thr.lane = 'lexy' then 'lexy' else 'christy' end, v_map,
          case when p_topic in ('salary', 'location', 'work_hours', 'job_details', 'company', 'interview', 'booking',
                                'process', 'other') then p_topic else 'other' end,
          p_now)
  returning id into v_id;
  return v_id;
end;
$$;

-- One link per 10 minutes (simulation wave 2): a lexy_link queued or sent on the thread in the last 10
-- minutes (a failed one does not count).
create or replace function screening_v2.whatsapp_lexy_link_recent(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.whatsapp_messages m
                  where m.thread_id = p_thread_id and m.purpose = 'reply' and m.reply_code = 'lexy_link'
                    and m.status <> 'failed' and m.created_at > p_now - interval '10 minutes');
$$;

-- One STOP or "Not interested" confirmation at a time (simulation round S5): true when the same
-- confirmation is open on the thread, or its code was queued there in the last 10 minutes.
create or replace function screening_v2.whatsapp_lexy_confirm_open(p_thread_id uuid, p_action text, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.whatsapp_threads t
                  where t.id = p_thread_id and t.pending_confirm = p_action)
      or exists (select 1 from screening_v2.whatsapp_messages m
                  where m.thread_id = p_thread_id and m.purpose = 'reply'
                    and m.reply_code = 'lexy_confirm_' || p_action
                    and m.created_at > p_now - interval '10 minutes');
$$;

-- Settle one Lexy chat turn. Nothing here changes an invite's state (W9): a proposed "no" or STOP
-- only sends the confirmation buttons (a STOP holds nothing, F2).
-- Simulation round:
--   S4 kind `unknown`: the worker decides whether the fixed line follows the checked words (p_fixed; false
--      needs words) and which fixed line it is (p_fixed_code: lexy_unknown, lexy_unknown_2, lexy_unknown_3,
--      so the same line never goes twice in a row, S2). The open question is recorded either way.
--   S5 kind `confirm`: nothing when the same confirmation is open or was queued in the last 10 minutes.
--   S7 a button tap reached the thread after the candidate's newest typed message: the tap decided, this
--      late answer sends nothing (an `unknown` question is still listed for staff).
--   Wave 2: `send_link` queues no link when one went in the last 10 minutes (sent 'link_recent'), unless
--      p_new_link (the link does not open).
create or replace function screening_v2.whatsapp_lexy_chat_settle(
  p_thread_id  uuid,
  p_claimed_at timestamptz,
  p_kind       text,
  p_text       text,
  p_action     text,
  p_topic      text,
  p_now        timestamptz,
  p_fixed      boolean default true,
  p_fixed_code text default 'lexy_unknown',
  p_new_link   boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_inv screening_v2.whatsapp_lexy_invites%rowtype;
  v_msg uuid;
begin
  if p_thread_id is null or p_claimed_at is null or p_now is null or not isfinite(p_now)
     or p_kind is null or p_kind not in ('reply', 'send_link', 'unknown', 'confirm', 'fallback')
     or (p_kind = 'reply' and (p_text is null or btrim(p_text) = '' or length(p_text) > 1000))
     or (p_kind in ('send_link', 'unknown') and p_text is not null and length(p_text) > 1000)
     or (p_kind = 'unknown' and p_fixed is not distinct from false and (p_text is null or btrim(p_text) = ''))
     or (p_kind = 'unknown' and coalesce(p_fixed_code, '') not in ('lexy_unknown', 'lexy_unknown_2', 'lexy_unknown_3'))
     or (p_kind = 'confirm' and (p_action is null or p_action not in ('no', 'stop'))) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id for update;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = p_thread_id for update;
  if v_thr.id is null or v_inv.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.whatsapp_lexy_invites
     set chat_lease_until = null,
         chat_pending_at = case when chat_pending_at <= p_claimed_at then null else chat_pending_at end,
         updated_at = p_now
   where id = v_inv.id;
  update screening_v2.whatsapp_threads set last_activity_at = p_now, updated_at = p_now where id = v_thr.id;
  if v_thr.opted_out_at is not null then
    return jsonb_build_object('status', 'ok', 'sent', 'none');
  end if;
  -- S7: a tap after the newest typed message already decided.
  if exists (select 1 from screening_v2.whatsapp_chat_messages b
              where b.thread_id = v_thr.id and b.direction = 'in' and b.kind = 'button'
                and b.created_at > coalesce((select max(cm.created_at) from screening_v2.whatsapp_chat_messages cm
                                              where cm.thread_id = v_thr.id and cm.direction = 'in' and cm.kind = 'text'),
                                            '-infinity'::timestamptz)) then
    if p_kind = 'unknown' then
      perform screening_v2.whatsapp_open_question_add(v_thr.id, p_topic, p_now);
    end if;
    return jsonb_build_object('status', 'ok', 'sent', 'none');
  end if;
  -- S5: one confirmation at a time.
  if p_kind = 'confirm' and screening_v2.whatsapp_lexy_confirm_open(v_thr.id, p_action, p_now) then
    return jsonb_build_object('status', 'ok', 'sent', 'none');
  end if;
  -- The model's filtered words go first (reply, or before the code-written link or the approved line).
  if p_kind in ('reply', 'send_link', 'unknown') and p_text is not null and btrim(p_text) <> '' then
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
    values (v_thr.id, 'out', 'text', p_text, p_now)
    returning id into v_msg;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'chat', p_now, v_msg);
  end if;
  if p_kind = 'reply' then
    return jsonb_build_object('status', 'ok', 'sent', 'chat');
  end if;
  if p_kind = 'send_link' then
    -- One link per 10 minutes (wave 2): the words went, the link went a moment ago. p_new_link (the
    -- candidate says the link does not open) sends a new one anyway.
    if screening_v2.whatsapp_lexy_link_recent(v_thr.id, p_now) and not coalesce(p_new_link, false) then
      return jsonb_build_object('status', 'ok', 'sent', 'link_recent');
    end if;
    -- The link is written by code, 1 ms after the model's words so it always comes second.
    update screening_v2.whatsapp_lexy_invites set link_sent_at = p_now where id = v_inv.id;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_link', p_now + interval '1 millisecond');
    return jsonb_build_object('status', 'ok', 'sent', 'link');
  end if;
  if p_kind = 'unknown' then
    if coalesce(p_fixed, true) then
      perform screening_v2.whatsapp_queue_reply(v_thr.id, p_fixed_code, p_now + interval '1 millisecond');
    end if;
    perform screening_v2.whatsapp_open_question_add(v_thr.id, p_topic, p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'unknown');
  end if;
  if p_kind = 'confirm' then
    if p_action = 'no' then
      update screening_v2.whatsapp_threads set pending_confirm = 'no', pending_confirm_at = p_now where id = v_thr.id;
    end if;
    perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_confirm_' || p_action, p_now);
    return jsonb_build_object('status', 'ok', 'sent', 'confirm_' || p_action);
  end if;
  update screening_v2.whatsapp_threads set needs_team = true where id = v_thr.id;
  perform screening_v2.whatsapp_queue_reply(v_thr.id, 'lexy_fallback', p_now);
  return jsonb_build_object('status', 'ok', 'sent', 'fallback');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5f. The Lexy reconcile (every 60 s, next to 0216's whatsapp_reconcile).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
--   1. a Lexy first message 0216 turned `unknown` (sending for 5 minutes) counts as sent (F11);
--   2. queued Lexy first messages of an earlier IST day -> failed expired;
--   3. stopped: the line opted out, or an unanswered STOP confirmation closed the thread;
--   4. undeliverable: Meta said later that the number cannot get the invite;
--   5. booked / interviewed, from the /book person gate (0154), oldest checked first, open invites and
--      (S6) every sent invite closed in the last 30 days; a booked invite whose booking is gone with
--      nothing live left reopens (or returns to not_interested); the booked message once when the 24 h
--      window is open and never after STOP;
--   6. application closed (the link went terminal);
--   7. expiry: 120 h after the invite without a booking; a request not sent within 3 IST days (refused
--      `not_sent_christy_busy` instead when Christy is still busy with the person, re-check N1);
--   8. retention: invites without a thread 90 days after their last change (threads go by 0216 step 6).
create or replace function screening_v2.whatsapp_lexy_reconcile(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim      integer := greatest(1, least(coalesce(p_limit, 200), 1000));
  v_today    date;
  v_unknown  integer := 0;
  v_qexp     integer := 0;
  v_stopped  integer := 0;
  v_undel    integer := 0;
  v_booked   integer := 0;
  v_reopen   integer := 0;
  v_done     integer := 0;
  v_bmsg     integer := 0;
  v_closed   integer := 0;
  v_expired  integer := 0;
  v_deleted  integer := 0;
  v_busy     integer := 0;
  v_rows     integer;
  v_code     text;
  r          record;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_today := screening_v2.phone_ist_date(p_now);

  -- 1.
  for r in
    select i.id, m.purpose, coalesce(m.claimed_at, m.status_at) as at, m.thread_id
      from screening_v2.whatsapp_lexy_invites i
      join screening_v2.whatsapp_messages m on m.thread_id = i.thread_id
     where m.status = 'unknown' and m.purpose in ('lexy_invite', 'lexy_reminder')
       and ((m.purpose = 'lexy_invite' and i.invite_sent_at is null and m.created_at >= i.requested_at)
            or (m.purpose = 'lexy_reminder' and i.reminder_sent_at is null))
     limit v_lim
  loop
    update screening_v2.whatsapp_lexy_invites
       set invite_sent_at = case when r.purpose = 'lexy_invite' then coalesce(invite_sent_at, r.at) else invite_sent_at end,
           reminder_sent_at = case when r.purpose = 'lexy_reminder' then coalesce(reminder_sent_at, r.at) else reminder_sent_at end,
           updated_at = p_now
     where id = r.id;
    update screening_v2.whatsapp_threads
       set last_outbound_at = coalesce(last_outbound_at, r.at), updated_at = p_now
     where id = r.thread_id;
    v_unknown := v_unknown + 1;
  end loop;

  -- 2.
  with x as (
    select m.id from screening_v2.whatsapp_messages m
     where m.status = 'queued' and m.purpose in ('lexy_invite', 'lexy_reminder') and m.ist_date < v_today
     limit v_lim for update skip locked)
  update screening_v2.whatsapp_messages m set status = 'failed', failure_code = 'expired', status_at = p_now
    from x where m.id = x.id;
  get diagnostics v_qexp = row_count;

  -- 3.
  for r in
    select i.id, i.candidate_id, t.id as thread_id
      from screening_v2.whatsapp_lexy_invites i
      join screening_v2.whatsapp_threads t on t.id = i.thread_id
     where (i.closed_at is null or i.closed_reason in ('booked', 'expired', 'refused'))
       and i.closed_reason is distinct from 'stopped'
       and (t.opted_out_at is not null or t.closed_reason = 'whatsapp_opt_out')
     limit v_lim
     -- Another machine's reconcile holds these rows: skip them (M1).
     for update of i skip locked
  loop
    -- An interview the person booked is not cancelled: staff see it and decide.
    if screening_v2.whatsapp_lexy_person_code(r.candidate_id, p_now) = 'already_booked' then
      update screening_v2.whatsapp_threads set needs_team = true where id = r.thread_id;
    end if;
    update screening_v2.whatsapp_lexy_invites
       set closed_reason = 'stopped', closed_at = p_now, refused_code = null, chat_pending_at = null,
           version = version + 1, updated_at = p_now
     where id = r.id and closed_reason is distinct from 'stopped';
    get diagnostics v_rows = row_count;
    v_stopped := v_stopped + v_rows;
  end loop;

  -- 4.
  with x as (
    select i.id from screening_v2.whatsapp_lexy_invites i
     where i.closed_at is null
       and exists (select 1 from screening_v2.whatsapp_messages m
                    where m.thread_id = i.thread_id and m.purpose = 'lexy_invite' and m.status = 'failed'
                      and m.created_at >= i.requested_at
                      and m.failure_code in ('meta_131026', 'meta_131050', 'meta_131021', 'bad_number'))
     limit v_lim)
  update screening_v2.whatsapp_lexy_invites i
     set closed_reason = 'undeliverable', closed_at = p_now, version = version + 1, updated_at = p_now
    from x where i.id = x.id;
  get diagnostics v_undel = row_count;

  -- 5. (Simulation round S6: also every invite that was SENT and closed in the last 30 days, however it
  --    was closed but interviewed: a booking makes it booked. A stopped one keeps STOP (step 3 would turn
  --    it back every minute) and only records booked_at. The booked message never after STOP.)
  for r in
    select i.id, i.candidate_id, i.closed_reason, i.thread_id, i.declined_at, t.last_inbound_at,
           (i.closed_reason = 'stopped' or t.opted_out_at is not null or t.closed_reason = 'whatsapp_opt_out') as stopped
      from screening_v2.whatsapp_lexy_invites i
      left join screening_v2.whatsapp_threads t on t.id = i.thread_id
     where i.candidate_id is not null
       and (i.closed_at is null
            or (i.closed_reason = 'booked' and i.closed_at > p_now - interval '30 days')
            or (i.invite_sent_at is not null and i.closed_reason <> 'interviewed'
                and i.closed_at > p_now - interval '30 days'))
     order by i.booking_checked_at nulls first, i.id
     limit v_lim
     -- Two API machines reconcile at once and walk the same rows in the same order: each row is taken by
     -- one of them only (M1), and every update below re-checks the state it read, so the "booked"
     -- message is queued once.
     for update of i skip locked
  loop
    v_code := screening_v2.whatsapp_lexy_person_code(r.candidate_id, p_now);
    update screening_v2.whatsapp_lexy_invites set booking_checked_at = p_now where id = r.id;
    if v_code = 'already_booked' and coalesce(r.stopped, false) then
      update screening_v2.whatsapp_lexy_invites set booked_at = p_now, version = version + 1, updated_at = p_now
       where id = r.id and booked_at is null;
    elsif v_code = 'already_booked' and r.closed_reason is distinct from 'booked' then
      update screening_v2.whatsapp_lexy_invites
         set booked_at = p_now, closed_reason = 'booked', closed_at = p_now, refused_code = null,
             version = version + 1, updated_at = p_now
       where id = r.id and closed_reason is not distinct from r.closed_reason;
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        v_booked := v_booked + 1;
        if r.thread_id is not null and r.last_inbound_at > p_now - interval '24 hours' then
          perform screening_v2.whatsapp_queue_reply(r.thread_id, 'lexy_booked', p_now);
          v_bmsg := v_bmsg + 1;
        end if;
      end if;
    elsif v_code = 'r1_completed' then
      update screening_v2.whatsapp_lexy_invites
         set closed_reason = 'interviewed', closed_at = p_now, version = version + 1, updated_at = p_now
       where id = r.id and (closed_reason is null or closed_reason = 'booked');
      get diagnostics v_rows = row_count;
      v_done := v_done + v_rows;
    elsif r.closed_reason = 'booked' and v_code = 'eligible' then
      -- The booking went away: open again, or back to "not interested" for someone who had declined.
      update screening_v2.whatsapp_lexy_invites
         set closed_reason = case when declined_at is not null then 'not_interested' end,
             closed_at = case when declined_at is not null then p_now end,
             version = version + 1, updated_at = p_now
       where id = r.id and closed_reason = 'booked';
      get diagnostics v_rows = row_count;
      v_reopen := v_reopen + v_rows;
    end if;
  end loop;

  -- 6.
  with x as (
    select i.id from screening_v2.whatsapp_lexy_invites i
      join screening_v2.ashby_application_links l on l.id = i.application_link_id
     where i.closed_at is null and l.terminal_state is not null
     limit v_lim)
  update screening_v2.whatsapp_lexy_invites i
     set closed_reason = 'application_closed', closed_at = p_now, version = version + 1, updated_at = p_now
    from x where i.id = x.id;
  get diagnostics v_closed = row_count;

  -- 7. (Re-check N1: a request never sent because Christy was still busy closes with its own reason.)
  with x as (
    select i.id from screening_v2.whatsapp_lexy_invites i
      join screening_v2.whatsapp_threads t on t.id = i.thread_id
     where i.closed_at is null
       and i.invite_sent_at is null
       and i.christy_wait_at is not null
       and screening_v2.phone_ist_date(i.requested_at) <= v_today - screening_v2.whatsapp_lexy_request_days()
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = i.thread_id and m.purpose in ('lexy_invite', 'lexy_reminder')
                          and m.status in ('queued', 'sending'))
       and screening_v2.whatsapp_lexy_christy_busy(i.candidate_id, t.recipient_sha256, p_now)
     limit v_lim)
  update screening_v2.whatsapp_lexy_invites i
     set closed_reason = 'refused', refused_code = 'not_sent_christy_busy', closed_at = p_now,
         chat_pending_at = null, version = version + 1, updated_at = p_now
    from x where i.id = x.id;
  get diagnostics v_busy = row_count;
  with x as (
    select i.id from screening_v2.whatsapp_lexy_invites i
     where i.closed_at is null
       and ((i.invite_sent_at is not null
             and i.invite_sent_at <= p_now - make_interval(hours => screening_v2.whatsapp_lexy_expire_hours()))
            or (i.invite_sent_at is null
                and screening_v2.phone_ist_date(i.requested_at) <= v_today - screening_v2.whatsapp_lexy_request_days()))
       and not exists (select 1 from screening_v2.whatsapp_messages m
                        where m.thread_id = i.thread_id and m.purpose in ('lexy_invite', 'lexy_reminder')
                          and m.status in ('queued', 'sending'))
     limit v_lim)
  update screening_v2.whatsapp_lexy_invites i
     set closed_reason = 'expired', closed_at = p_now, chat_pending_at = null, version = version + 1, updated_at = p_now
    from x where i.id = x.id;
  get diagnostics v_expired = row_count;

  -- 8.
  with x as (
    select i.id from screening_v2.whatsapp_lexy_invites i
     where i.thread_id is null
       and i.updated_at < p_now - make_interval(days => screening_v2.whatsapp_retention_days())
     limit v_lim)
  delete from screening_v2.whatsapp_lexy_invites i using x where i.id = x.id;
  get diagnostics v_deleted = row_count;

  return jsonb_build_object('status', 'ok', 'unknown', v_unknown, 'queued_expired', v_qexp, 'stopped', v_stopped,
                            'undeliverable', v_undel, 'booked', v_booked, 'booked_msgs', v_bmsg,
                            'reopened', v_reopen, 'interviewed', v_done, 'closed_application', v_closed,
                            'expired', v_expired, 'not_sent_christy_busy', v_busy, 'deleted', v_deleted);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5g. The automatic trigger: an application enters an R1 stage (design 3.2).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- One cheap call from the Ashby signal path (and the sweep). Decides nothing about the person: it only
-- records that this application may have entered R1 after the baseline; the auto worker reads Ashby
-- (application.info is the truth) before anything is sent. Answers {status, result}:
-- off | held | before_baseline | not_r1 | held_now | exists | queued | invalid.
create or replace function screening_v2.whatsapp_lexy_stage_nudge(
  p_ashby_application_id text, p_stage_id text, p_received_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
  v_app text := lower(p_ashby_application_id);
  v_n   integer;
  v_id  uuid;
begin
  if v_app is null or v_app !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_stage_id is null or p_stage_id !~ '^[A-Za-z0-9_.:-]+$' or length(p_stage_id) > 256
     or p_received_at is null or not isfinite(p_received_at) then
    return jsonb_build_object('status', 'ok', 'result', 'invalid');
  end if;
  -- While auto is off this is one primary-key read and nothing else.
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default';
  if not coalesce(v_ctl.lexy_auto_on, false) then
    return jsonb_build_object('status', 'ok', 'result', 'off');
  end if;
  if v_ctl.lexy_auto_held_at is not null then
    return jsonb_build_object('status', 'ok', 'result', 'held');
  end if;
  if v_ctl.lexy_auto_on_at is null or p_received_at < v_ctl.lexy_auto_on_at then
    return jsonb_build_object('status', 'ok', 'result', 'before_baseline');
  end if;
  if not exists (select 1 from screening_v2.ashby_stage_catalog s
                  where s.stage_id = p_stage_id and s.milestone = 'r1') then
    return jsonb_build_object('status', 'ok', 'result', 'not_r1');
  end if;
  if exists (select 1 from screening_v2.whatsapp_lexy_invites i where i.ashby_application_id = v_app) then
    return jsonb_build_object('status', 'ok', 'result', 'exists');
  end if;
  -- The burst guard, under the control row lock: more than 50 auto requests in 10 minutes (a bulk stage
  -- move) holds auto until an admin switches it on again.
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if v_ctl.lexy_auto_held_at is not null or not v_ctl.lexy_auto_on then
    return jsonb_build_object('status', 'ok', 'result', 'held');
  end if;
  select count(*) into v_n from screening_v2.whatsapp_lexy_invites i
   where i.source = 'auto_r1' and i.created_at > p_received_at - interval '10 minutes';
  if v_n >= screening_v2.whatsapp_lexy_auto_burst() then
    update screening_v2.whatsapp_control
       set lexy_auto_held_at = p_received_at, lexy_auto_held_reason = 'burst'
     where control_key = 'default';
    return jsonb_build_object('status', 'ok', 'result', 'held_now');
  end if;
  -- The baseline in force now goes with the request: the worker fences Ashby's real R1 entry time with
  -- it (F15: the signal's time is when HIKU received it, which a late or re-driven webhook moves).
  insert into screening_v2.whatsapp_lexy_invites
    (ashby_application_id, source, requested_at, stage_entered_at, auto_baseline_at, created_at, updated_at)
  values (v_app, 'auto_r1', p_received_at, p_received_at, v_ctl.lexy_auto_on_at, p_received_at, p_received_at)
  on conflict (ashby_application_id) do nothing
  returning id into v_id;
  return jsonb_build_object('status', 'ok', 'result', case when v_id is null then 'exists' else 'queued' end);
end;
$$;

-- What the sweep (lost-webhook backstop) and the auto worker need: the switch, the hold, the baseline,
-- the enabled live mappings (both kinds, newest first, at most 20) and the stage ids labelled R1.
create or replace function screening_v2.whatsapp_lexy_sweep_targets(p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'status', 'ok',
    'on', coalesce(c.lexy_auto_on, false),
    'held', c.lexy_auto_held_at is not null,
    'on_at', c.lexy_auto_on_at,
    'jobs', coalesce((select jsonb_agg(jsonb_build_object('job_mapping_id', m.id, 'external_job_id', m.external_job_id,
                                                         'kind', m.mapping_kind) order by m.updated_at desc, m.id)
                        from (select * from screening_v2.ashby_job_mappings m
                               where m.provider = 'ashby' and m.status = 'enabled' and m.archived_at is null
                               order by m.updated_at desc, m.id limit 20) m), '[]'::jsonb),
    'r1_stage_ids', coalesce((select jsonb_agg(s.stage_id order by s.stage_id)
                                from (select s.stage_id from screening_v2.ashby_stage_catalog s
                                       where s.milestone = 'r1' and s.not_in_plan_since is null
                                       order by s.stage_id limit 500) s), '[]'::jsonb))
    from screening_v2.whatsapp_control c
   where c.control_key = 'default';
$$;

-- The auto worker takes unresolved auto invites (no link yet), each leased for 2 minutes. Nothing while
-- auto is off. Answers {status, items:[{invite_id, ashby_application_id, stage_entered_at, attempts,
-- baseline_at}]} (baseline_at: the auto baseline when the request was recorded, F15).
create or replace function screening_v2.whatsapp_lexy_auto_claim(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 10), 50));
  v_items jsonb := '[]'::jsonb;
  r       screening_v2.whatsapp_lexy_invites%rowtype;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if not coalesce((select c.lexy_auto_on from screening_v2.whatsapp_control c where c.control_key = 'default'), false) then
    return jsonb_build_object('status', 'ok', 'items', v_items);
  end if;
  for r in
    select * from screening_v2.whatsapp_lexy_invites i
     where i.source = 'auto_r1' and i.application_link_id is null and i.closed_at is null
       and (i.auto_next_at is null or i.auto_next_at <= p_now)
       and (i.auto_lease_until is null or i.auto_lease_until < p_now)
     order by i.requested_at, i.id
     limit v_lim
     for update skip locked
  loop
    update screening_v2.whatsapp_lexy_invites
       set auto_lease_until = p_now + interval '2 minutes', auto_attempts = least(auto_attempts + 1, 100), updated_at = p_now
     where id = r.id;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'invite_id', r.id, 'ashby_application_id', r.ashby_application_id,
      'stage_entered_at', r.stage_entered_at, 'attempts', r.auto_attempts + 1, 'baseline_at', r.auto_baseline_at));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items);
end;
$$;

-- The auto worker's verdict on one invite. p_outcome:
--   linked  (p_application_link_id: the application's HIKU link, imported if it was not there): the
--           local checks run (switch lexy_auto) and the thread is opened, or the invite is closed;
--   refused (p_code): Ashby said no (not Active, not in an R1 stage, job not mapped, no mobile, the
--           application is gone (Ashby 404), ...);
--   retry   (Ashby down): backoff 1, 2, 4 ... 60 minutes, then once an hour, never refused for that;
--           reconcile step 7 expires the request after 3 IST days (minor 13, F10).
-- Christy busy with the person: the thread is opened and the invite waits (F6).
-- Answers {status, result: queued | waiting | refused | retry, code?}.
create or replace function screening_v2.whatsapp_lexy_auto_settle(
  p_invite_id uuid, p_outcome text, p_application_link_id uuid, p_code text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_inv  screening_v2.whatsapp_lexy_invites%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_code text;
begin
  if p_invite_id is null or p_outcome is null or p_outcome not in ('linked', 'refused', 'retry')
     or (p_outcome = 'linked' and p_application_link_id is null)
     or (p_outcome = 'refused' and (p_code is null or p_code !~ '^[a-z0-9_]{1,48}$'))
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where id = p_invite_id for update;
  if v_inv.id is null or v_inv.source <> 'auto_r1' then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_inv.closed_at is not null or v_inv.application_link_id is not null then
    return jsonb_build_object('status', 'ignored');
  end if;
  if p_outcome = 'retry' then
    update screening_v2.whatsapp_lexy_invites
       set auto_lease_until = null,
           auto_next_at = p_now + make_interval(mins => least(60.0, 2 ^ greatest(v_inv.auto_attempts - 1, 0))::integer),
           updated_at = p_now
     where id = v_inv.id;
    return jsonb_build_object('status', 'ok', 'result', 'retry');
  end if;
  if p_outcome = 'refused' then
    update screening_v2.whatsapp_lexy_invites
       set closed_reason = 'refused', refused_code = p_code, closed_at = p_now, auto_lease_until = null,
           version = version + 1, updated_at = p_now
     where id = v_inv.id;
    return jsonb_build_object('status', 'ok', 'result', 'refused', 'code', p_code);
  end if;
  select * into v_link from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby';
  if v_link.id is null or lower(v_link.external_application_id) <> v_inv.ashby_application_id then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  update screening_v2.whatsapp_lexy_invites
     set application_link_id = v_link.id, candidate_id = v_link.candidate_id, job_mapping_id = v_link.job_mapping_id,
         job_title = screening_v2.whatsapp_lexy_link_title(v_link.id), auto_lease_until = null, updated_at = p_now
   where id = v_inv.id;
  -- One person at a time across machines (minor 1), as a manual request.
  perform screening_v2.whatsapp_lexy_lock_person(v_link.id);
  v_code := screening_v2.whatsapp_lexy_refusal(v_link.id, 'auto_r1', null, v_inv.id, p_now);
  if (v_code is null or v_code = 'christy_in_progress')
     and screening_v2.whatsapp_lexy_open_thread(v_inv.id, p_now) is null then
    v_code := 'no_mobile';
  end if;
  if v_code = 'christy_in_progress' then
    update screening_v2.whatsapp_lexy_invites set christy_wait_at = p_now where id = v_inv.id;
    return jsonb_build_object('status', 'ok', 'result', 'waiting', 'code', v_code);
  end if;
  if v_code is not null then
    -- A passing state (auto switched off meanwhile, paused) still closes an auto request: it is not
    -- planned again by itself.
    perform screening_v2.whatsapp_lexy_close_for(v_inv.id, v_code, p_now);
    update screening_v2.whatsapp_lexy_invites
       set closed_reason = 'refused', refused_code = v_code, closed_at = p_now, version = version + 1, updated_at = p_now
     where id = v_inv.id and closed_at is null;
    return jsonb_build_object('status', 'ok', 'result', 'refused', 'code', v_code);
  end if;
  return jsonb_build_object('status', 'ok', 'result', 'queued');
end;
$$;

-- The sweep's filter (minor 11): which of these Ashby application ids already have an invite row
-- (any state), so the sweep skips them before reading their stage history. At most 100 ids.
create or replace function screening_v2.whatsapp_lexy_invites_known(p_ids text[])
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
    when p_ids is null or cardinality(p_ids) > 100 then jsonb_build_object('status', 'invalid_request')
    else jsonb_build_object('status', 'ok', 'known', coalesce((
      select jsonb_agg(i.ashby_application_id order by i.ashby_application_id)
        from screening_v2.whatsapp_lexy_invites i
       where i.ashby_application_id = any (array(select lower(x) from unnest(p_ids) x))), '[]'::jsonb))
  end;
$$;

-- The stage catalogue refresh notes each mapped job's interview plan (best effort, codes only).
-- p_items: [{job_id, plan_id}], at most 400.
create or replace function screening_v2.whatsapp_lexy_note_job_plans(p_items jsonb, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_item jsonb;
  v_n    integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 400
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    continue when coalesce(v_item ->> 'job_id', '') !~ '^[A-Za-z0-9_.:-]+$' or length(v_item ->> 'job_id') > 256
               or (v_item ->> 'plan_id' is not null
                   and (v_item ->> 'plan_id' !~ '^[A-Za-z0-9_.:-]+$' or length(v_item ->> 'plan_id') > 256));
    insert into screening_v2.whatsapp_lexy_job_plans (external_job_id, interview_plan_id, read_at)
    values (v_item ->> 'job_id', v_item ->> 'plan_id', p_now)
    on conflict (external_job_id) do update
      set interview_plan_id = excluded.interview_plan_id, read_at = excluded.read_at;
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('status', 'ok', 'noted', v_n);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5h. Inbound routing when one number has several threads (design 1.4 step 5).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- A thread can still change state from a typed reply.
create or replace function screening_v2.whatsapp_thread_open(p_thread_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select t.pending_confirm is not null
        or (t.opted_out_at is null and t.closed_reason is null and case
             when t.lane = 'lexy' then exists (select 1 from screening_v2.whatsapp_lexy_invites i
                                               where i.thread_id = t.id and i.closed_at is null)
             else exists (select 1 from (select e.terminal_at from screening_v2.phone_engagements e
                                          where e.application_link_id = t.application_link_id
                                          order by e.cycle_number desc, e.created_at desc, e.id desc limit 1) e
                           where e.terminal_at is null)
                  and (t.lane = 'warm' or t.answer is null or t.answer = 'yes') end)
      from screening_v2.whatsapp_threads t where t.id = p_thread_id), false);
$$;

-- Among the threads 0216 would have called ambiguous (written to this number in the last 7 days), only
-- when one of them is Lexy's: exactly one open thread takes the message; none open: the newest written
-- one; several open: null (0216's ambiguous reply stays). A number with only Christy threads is left
-- exactly as 0216 treats it.
create or replace function screening_v2.whatsapp_route_open_thread(p_digest text, p_now timestamptz)
returns uuid
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_open uuid[];
  v_new  uuid;
begin
  if not exists (select 1 from screening_v2.whatsapp_threads t
                  where t.recipient_sha256 = p_digest and t.lane = 'lexy'
                    and t.last_outbound_at > p_now - interval '7 days') then
    return null;
  end if;
  select array_agg(t.id order by t.last_outbound_at desc, t.id) into v_open
    from screening_v2.whatsapp_threads t
   where t.recipient_sha256 = p_digest and t.last_outbound_at > p_now - interval '7 days'
     and screening_v2.whatsapp_thread_open(t.id, p_now);
  if coalesce(cardinality(v_open), 0) = 1 then
    return v_open[1];
  end if;
  if coalesce(cardinality(v_open), 0) > 1 then
    return null;
  end if;
  select t.id into v_new from screening_v2.whatsapp_threads t
   where t.recipient_sha256 = p_digest and t.last_outbound_at > p_now - interval '7 days'
   order by t.last_outbound_at desc, t.id limit 1;
  return v_new;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5i. Switches, test numbers, approved answers, open questions (staff, audited, codes only).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- p_switch: lexy_manual | lexy_auto. Compare-and-set on version; one audit row. Turning lexy_auto on
-- (again) stamps the baseline and clears a burst hold.
create or replace function screening_v2.set_whatsapp_lexy_switch(
  p_switch text, p_on boolean, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_switch is null or p_switch not in ('lexy_manual', 'lexy_auto') or p_on is null
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  update screening_v2.whatsapp_control
     set lexy_manual_on = case when p_switch = 'lexy_manual' then p_on else lexy_manual_on end,
         lexy_auto_on = case when p_switch = 'lexy_auto' then p_on else lexy_auto_on end,
         lexy_auto_on_at = case when p_switch = 'lexy_auto' and p_on then p_now else lexy_auto_on_at end,
         lexy_auto_held_at = case when p_switch = 'lexy_auto' and p_on then null else lexy_auto_held_at end,
         lexy_auto_held_reason = case when p_switch = 'lexy_auto' and p_on then null else lexy_auto_held_reason end,
         lexy_ever_on_at = case when p_on then coalesce(lexy_ever_on_at, p_now) else lexy_ever_on_at end,
         version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, p_switch, p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- p_action: add (p_digest: sha256 hex of the E.164 number, computed by the API) | clear. At most 10.
create or replace function screening_v2.whatsapp_lexy_test_number(
  p_action text, p_digest text, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl  screening_v2.whatsapp_control%rowtype;
  v_list text[];
begin
  if p_action is null or p_action not in ('add', 'clear') or p_now is null or not isfinite(p_now)
     or (p_action = 'add' and (p_digest is null or p_digest !~ '^[0-9a-f]{64}$')) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  if p_action = 'clear' then
    v_list := '{}'::text[];
  elsif p_digest = any (v_ctl.lexy_test_digests) then
    v_list := v_ctl.lexy_test_digests;
  elsif cardinality(v_ctl.lexy_test_digests) >= 10 then
    return jsonb_build_object('status', 'too_many', 'version', v_ctl.version,
                              'count', cardinality(v_ctl.lexy_test_digests));
  else
    v_list := v_ctl.lexy_test_digests || p_digest;
  end if;
  update screening_v2.whatsapp_control
     set lexy_test_digests = v_list, version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'lexy_test_numbers', p_action = 'add', v_ctl.version + 1);
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, count)
  values (p_now, p_actor, case when p_action = 'add' then 'test_number_add' else 'test_number_clear' end,
          cardinality(v_list));
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1, 'count', cardinality(v_list));
end;
$$;

-- p_op: add | edit (compare-and-set) | archive. At most 200 active answers.
create or replace function screening_v2.whatsapp_answers_write(
  p_op text, p_id uuid, p_bot text, p_job_mapping_id uuid, p_question text, p_answer text,
  p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.whatsapp_answers%rowtype;
  v_q   text := btrim(coalesce(p_question, ''));
  v_a   text := btrim(coalesce(p_answer, ''));
  v_id  uuid;
begin
  if p_op is null or p_op not in ('add', 'edit', 'archive') or p_now is null or not isfinite(p_now)
     or (p_op <> 'add' and p_id is null) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_op in ('add', 'edit') then
    if p_bot is null or p_bot not in ('lexy', 'christy', 'both')
       or char_length(v_q) not between 1 and 300 or char_length(v_a) not between 1 and 600 then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    if screening_v2.whatsapp_text_has_contact(v_q) or screening_v2.whatsapp_text_has_contact(v_a) then
      return jsonb_build_object('status', 'contact_in_text');
    end if;
  end if;
  if p_op = 'add' then
    perform pg_advisory_xact_lock(hashtext('whatsapp_answers_write'));
    if (select count(*) from screening_v2.whatsapp_answers where status = 'active') >= 200 then
      return jsonb_build_object('status', 'too_many');
    end if;
    insert into screening_v2.whatsapp_answers
      (bot, job_mapping_id, question, answer, created_by, updated_by, created_at, updated_at)
    values (p_bot, p_job_mapping_id, v_q, v_a, p_actor, p_actor, p_now, p_now)
    returning id into v_id;
    insert into screening_v2.whatsapp_staff_events (at, actor_id, action, answer_id) values (p_now, p_actor, 'answer_add', v_id);
    return jsonb_build_object('status', 'ok', 'id', v_id, 'version', 1);
  end if;
  select * into v_row from screening_v2.whatsapp_answers where id = p_id for update;
  if v_row.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_op = 'edit' then
    if p_expected_version is distinct from v_row.version then
      return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
    end if;
    update screening_v2.whatsapp_answers
       set bot = p_bot, job_mapping_id = p_job_mapping_id, question = v_q, answer = v_a,
           version = version + 1, updated_by = p_actor, updated_at = p_now
     where id = v_row.id;
    insert into screening_v2.whatsapp_staff_events (at, actor_id, action, answer_id) values (p_now, p_actor, 'answer_edit', v_row.id);
    return jsonb_build_object('status', 'ok', 'id', v_row.id, 'version', v_row.version + 1);
  end if;
  update screening_v2.whatsapp_answers
     set status = 'archived', version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = v_row.id;
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, answer_id) values (p_now, p_actor, 'answer_archive', v_row.id);
  return jsonb_build_object('status', 'ok', 'id', v_row.id, 'version', v_row.version + 1);
end;
$$;

create or replace function screening_v2.whatsapp_answers_list(p_include_archived boolean)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object('status', 'ok', 'items', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', a.id, 'bot', a.bot, 'job_mapping_id', a.job_mapping_id,
             'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
                             left join screening_v2.roles ro on ro.id = m.role_id where m.id = a.job_mapping_id),
             'question', a.question, 'answer', a.answer, 'status', a.status, 'version', a.version,
             'updated_at', a.updated_at) order by a.updated_at desc, a.id)
      from screening_v2.whatsapp_answers a
     where coalesce(p_include_archived, false) or a.status = 'active'), '[]'::jsonb));
$$;

-- Open questions, newest first, with the candidate's words. p_owner_id: the interviewer scope.
-- p_cursor: '<epoch microseconds>:<uuid>' of the last row of the previous page.
create or replace function screening_v2.whatsapp_open_question_list(p_owner_id uuid, p_cursor text, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_at    timestamptz;
  v_id    uuid;
  v_items jsonb;
  v_n     integer;
begin
  if p_cursor is not null then
    if p_cursor !~ '^[0-9]{1,20}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    v_at := to_timestamp(split_part(p_cursor, ':', 1)::numeric / 1000000);
    v_id := split_part(p_cursor, ':', 2)::uuid;
  end if;
  select coalesce(jsonb_agg(x.item order by x.created_at desc, x.id desc), '[]'::jsonb), count(*)
    into v_items, v_n
    from (
      select q.id, q.created_at, jsonb_build_object(
               'id', q.id, 'thread_id', q.thread_id, 'bot', q.bot, 'topic', q.topic,
               'job_mapping_id', q.job_mapping_id,
               'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
                               left join screening_v2.roles ro on ro.id = m.role_id where m.id = q.job_mapping_id),
               'text', (select cm.body from screening_v2.whatsapp_chat_messages cm where cm.id = q.chat_message_id),
               'created_at', q.created_at) as item
        from screening_v2.whatsapp_open_questions q
        join screening_v2.whatsapp_threads t on t.id = q.thread_id
        left join screening_v2.candidates k on k.id = t.candidate_id
       where q.resolved_at is null
         and (p_owner_id is null or k.owner_id = p_owner_id)
         and (v_at is null or (q.created_at, q.id) < (v_at, v_id))
       order by q.created_at desc, q.id desc
       limit v_lim) x;
  return jsonb_build_object('status', 'ok', 'items', v_items,
    'next_cursor', case when v_n = v_lim then (
      select floor(extract(epoch from (e ->> 'created_at')::timestamptz) * 1000000)::bigint::text || ':' || (e ->> 'id')
        from jsonb_array_elements(v_items) with ordinality a(e, n) order by a.n desc limit 1) end);
end;
$$;

-- p_op: dismiss | answered (p_answer_id).
create or replace function screening_v2.whatsapp_open_question_resolve(
  p_id uuid, p_op text, p_answer_id uuid, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thread uuid;
begin
  if p_id is null or p_op is null or p_op not in ('dismiss', 'answered') or p_now is null or not isfinite(p_now)
     or (p_op = 'answered' and p_answer_id is null) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  update screening_v2.whatsapp_open_questions
     set resolved_at = p_now, resolved_by = p_actor,
         resolution = case when p_op = 'dismiss' then 'dismissed' else 'answered' end,
         resolved_answer_id = case when p_op = 'answered' then p_answer_id end
   where id = p_id and resolved_at is null
  returning thread_id into v_thread;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  -- With the object (minor 9): which question of which conversation.
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, answer_id, question_id, thread_id)
  values (p_now, p_actor, case when p_op = 'dismiss' then 'question_dismiss' else 'question_answered' end, p_answer_id,
          p_id, v_thread);
  return jsonb_build_object('status', 'ok');
end;
$$;

create or replace function screening_v2.whatsapp_conversation_done(p_thread_id uuid, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_thread_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  update screening_v2.whatsapp_threads set needs_team = false, updated_at = p_now where id = p_thread_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  insert into screening_v2.whatsapp_staff_events (at, actor_id, action, thread_id, count)
  values (p_now, p_actor, 'conversation_done', p_thread_id, 1);
  return jsonb_build_object('status', 'ok');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5j. Reads for the HIKU WhatsApp page and the candidate page (codes; the API renders the words).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_overview_v2(p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'status', 'ok',
    'version', c.version,
    'switches', jsonb_build_object(
      'warm', c.warm_on, 'cold', c.cold_on, 'tests', c.tests_on,
      'paused', c.paused_at is not null, 'pause_reason', c.pause_reason,
      'cold_rule_in_force', c.cold_first_on_at is not null or c.tests_first_on_at is not null,
      'lexy_manual', c.lexy_manual_on, 'lexy_auto', c.lexy_auto_on, 'lexy_auto_on_at', c.lexy_auto_on_at,
      'lexy_auto_held', c.lexy_auto_held_at is not null, 'lexy_auto_held_reason', c.lexy_auto_held_reason,
      'test_numbers_count', cardinality(c.lexy_test_digests)),
    'sender', jsonb_build_object('healthy', screening_v2.whatsapp_sender_healthy(p_now), 'last_beat_at', c.sender_ok_at),
    'today', (select jsonb_build_object(
                'used', count(*),
                'christy', jsonb_build_object('warm', count(*) filter (where m.purpose = 'warm_notice'),
                                              'cold', count(*) filter (where m.purpose = 'cold_question')),
                'lexy', jsonb_build_object('invites', count(*) filter (where m.purpose = 'lexy_invite'),
                                           'reminders', count(*) filter (where m.purpose = 'lexy_reminder')))
                from screening_v2.whatsapp_messages m
               where m.ist_date = screening_v2.phone_ist_date(p_now)
                 and m.purpose in ('warm_notice', 'cold_question', 'lexy_invite', 'lexy_reminder')
                 and m.status in ('queued', 'sending', 'sent', 'delivered', 'read', 'unknown')),
    'needs_team', (select count(*) from screening_v2.whatsapp_threads t where t.needs_team),
    'open_questions', (select count(*) from screening_v2.whatsapp_open_questions q where q.resolved_at is null),
    -- Enabled jobs whose Ashby plan has no stage labelled R1 (or whose plan was never read): auto
    -- cannot see their R1 entries.
    'jobs_without_r1', coalesce((
      select jsonb_agg(jsonb_build_object('job_mapping_id', m.id,
                                          'title', coalesce(nullif(btrim(m.label), ''), ro.title),
                                          'plan_read', p.external_job_id is not null)
                       order by m.updated_at desc, m.id)
        from screening_v2.ashby_job_mappings m
        left join screening_v2.roles ro on ro.id = m.role_id
        left join screening_v2.whatsapp_lexy_job_plans p on p.external_job_id = m.external_job_id
       where m.provider = 'ashby' and m.status = 'enabled' and m.archived_at is null
         and not exists (select 1 from screening_v2.ashby_stage_catalog s
                          where p.interview_plan_id is not null and s.interview_plan_id = p.interview_plan_id
                            and s.milestone = 'r1' and s.not_in_plan_since is null)), '[]'::jsonb))
    from screening_v2.whatsapp_control c
   where c.control_key = 'default';
$$;

-- The messages of one thread, oldest first: our first messages and fixed replies as codes, chat words,
-- the candidate's words and buttons.
create or replace function screening_v2.whatsapp_thread_messages(p_thread_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select jsonb_agg(x.item order by x.at, x.ord) from (
      select jsonb_build_object('id', wm.id, 'at', coalesce(wm.sent_at, wm.created_at),
                                'from', case when t.lane = 'lexy' then 'lexy' else 'christy' end,
                                'kind', case when wm.purpose = 'reply' then 'text' else 'template' end,
                                'code', case when wm.purpose = 'reply' then wm.reply_code
                                             when t.lane = 'lexy' then wm.purpose else t.lane end,
                                'text', (select cm.body from screening_v2.whatsapp_chat_messages cm
                                          where cm.id = wm.chat_message_id),
                                'status', wm.status) as item,
             coalesce(wm.sent_at, wm.created_at) as at, 0 as ord
        from screening_v2.whatsapp_messages wm
        join screening_v2.whatsapp_threads t on t.id = wm.thread_id
       where wm.thread_id = p_thread_id and wm.status <> 'skipped'
      union all
      select jsonb_build_object('id', cm.id, 'at', cm.created_at, 'from', 'candidate',
                                'kind', cm.kind, 'code', null, 'text', cm.body, 'status', null),
             cm.created_at, 1
        from screening_v2.whatsapp_chat_messages cm
       where cm.thread_id = p_thread_id and cm.direction = 'in') x), '[]'::jsonb);
$$;

-- One row of the conversation list, or a thread header (no message text).
create or replace function screening_v2.whatsapp_thread_header(p_thread_id uuid, p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'thread_id', t.id, 'candidate_id', t.candidate_id, 'name', k.name,
    'job_title', case when t.lane = 'lexy' then i.job_title
                      else screening_v2.whatsapp_lexy_link_title(t.application_link_id) end,
    'bot', case when t.lane = 'lexy' then 'lexy' else 'christy' end,
    'lane', t.lane,
    'state', case when t.lane = 'lexy' then screening_v2.whatsapp_lexy_state(i.id, p_now)
                  else screening_v2.whatsapp_thread_state(t.id) end,
    'needs_team', t.needs_team,
    'opted_out', t.opted_out_at is not null,
    'last_activity_at', t.last_activity_at,
    'last_from', case when t.last_inbound_at is null and t.last_outbound_at is null then null
                      when t.last_inbound_at >= coalesce(t.last_outbound_at, '-infinity'::timestamptz) then 'candidate'
                      when t.lane = 'lexy' then 'lexy' else 'christy' end)
    from screening_v2.whatsapp_threads t
    left join screening_v2.candidates k on k.id = t.candidate_id
    left join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id
   where t.id = p_thread_id;
$$;

-- p_filters: {bot?, state?, needs_team?, q?}. p_owner_id: the interviewer scope. Newest activity first;
-- p_cursor '<epoch microseconds>:<uuid>'.
create or replace function screening_v2.whatsapp_conversation_list(
  p_owner_id uuid, p_filters jsonb, p_cursor text, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_bot   text := p_filters ->> 'bot';
  v_state text := p_filters ->> 'state';
  v_need  boolean;
  v_q     text := nullif(btrim(left(coalesce(p_filters ->> 'q', ''), 80)), '');
  v_at    timestamptz;
  v_id    uuid;
  v_now   timestamptz := now();
  v_items jsonb := '[]'::jsonb;
  v_n     integer := 0;
  v_lat   timestamptz;
  v_lid   uuid;
  v_h     jsonb;
  r       record;
begin
  if p_filters is not null and jsonb_typeof(p_filters) <> 'object' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if (v_bot is not null and v_bot not in ('christy', 'lexy'))
     or (v_state is not null and v_state !~ '^[a-z_]{1,32}$') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if jsonb_typeof(p_filters -> 'needs_team') = 'boolean' then
    v_need := (p_filters ->> 'needs_team')::boolean;
  end if;
  if p_cursor is not null then
    if p_cursor !~ '^[0-9]{1,20}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    v_at := to_timestamp(split_part(p_cursor, ':', 1)::numeric / 1000000);
    v_id := split_part(p_cursor, ':', 2)::uuid;
  end if;
  for r in
    select t.id, t.last_activity_at
      from screening_v2.whatsapp_threads t
      left join screening_v2.candidates k on k.id = t.candidate_id
     where (p_owner_id is null or k.owner_id = p_owner_id)
       and (v_bot is null or (v_bot = 'lexy') = (t.lane = 'lexy'))
       and (v_need is null or t.needs_team = v_need)
       and (v_q is null or k.name ilike '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%')
       and (v_at is null or (t.last_activity_at, t.id) < (v_at, v_id))
     order by t.last_activity_at desc, t.id desc
     limit 2000
  loop
    v_h := screening_v2.whatsapp_thread_header(r.id, v_now);
    continue when v_state is not null and v_h ->> 'state' is distinct from v_state;
    v_items := v_items || jsonb_build_array(v_h - 'lane' - 'opted_out');
    v_n := v_n + 1;
    v_lat := r.last_activity_at;
    v_lid := r.id;
    exit when v_n >= v_lim;
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items,
    'next_cursor', case when v_n >= v_lim then
      floor(extract(epoch from v_lat) * 1000000)::bigint::text || ':' || v_lid::text end);
end;
$$;

create or replace function screening_v2.whatsapp_conversation_view(p_thread_id uuid, p_owner_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr screening_v2.whatsapp_threads%rowtype;
  v_inv screening_v2.whatsapp_lexy_invites%rowtype;
  v_own uuid;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_owner_id is not null then
    select k.owner_id into v_own from screening_v2.candidates k where k.id = v_thr.candidate_id;
    if v_own is distinct from p_owner_id then
      return jsonb_build_object('status', 'not_found');
    end if;
  end if;
  select * into v_inv from screening_v2.whatsapp_lexy_invites where thread_id = v_thr.id;
  return jsonb_build_object(
    'status', 'ok',
    'thread', (screening_v2.whatsapp_thread_header(v_thr.id, now()) - 'thread_id' - 'last_from' - 'last_activity_at')
              || jsonb_build_object('id', v_thr.id),
    'invite', case when v_inv.id is null then null else jsonb_build_object(
                'id', v_inv.id, 'state', screening_v2.whatsapp_lexy_state(v_inv.id, now()), 'source', v_inv.source,
                'requested_at', v_inv.requested_at, 'invite_sent_at', v_inv.invite_sent_at,
                'reminder_sent_at', v_inv.reminder_sent_at, 'link_sent_at', v_inv.link_sent_at,
                'booked_at', v_inv.booked_at, 'closed_reason', v_inv.closed_reason, 'closed_at', v_inv.closed_at,
                'refused_code', v_inv.refused_code,
                -- "Send again" (minor 7): exactly what whatsapp_lexy_invite_again accepts.
                'again_at', v_inv.again_at,
                'can_invite_again', v_inv.closed_reason is not distinct from 'expired' and v_inv.again_at is null
                                    and v_inv.thread_id is not null) end,
    'messages', screening_v2.whatsapp_thread_messages(v_thr.id),
    'window_open_until', v_thr.last_inbound_at + interval '24 hours');
end;
$$;

-- The candidate page panel (replaces 0216's whatsapp_candidate_view in the API): every lane, plus
-- whether Lexy can be offered for the candidate's newest open application.
create or replace function screening_v2.whatsapp_candidate_view_v2(p_candidate_id uuid, p_public_booking_on boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link uuid;
  v_code text;
begin
  select l.id into v_link from screening_v2.ashby_application_links l
   where l.candidate_id = p_candidate_id and l.provider = 'ashby' and l.terminal_state is null
   order by l.created_at desc, l.id desc limit 1;
  if v_link is not null then
    v_code := screening_v2.whatsapp_lexy_check(v_link, p_public_booking_on, now());
  else
    v_code := 'no_application';
  end if;
  return jsonb_build_object(
    'first_name', (select split_part(btrim(coalesce(k.name, '')), ' ', 1)
                     from screening_v2.candidates k where k.id = p_candidate_id),
    'threads', coalesce((
      select jsonb_agg((screening_v2.whatsapp_thread_header(t.id, now())
                         - 'thread_id' - 'candidate_id' - 'name' - 'last_from' - 'last_activity_at' - 'opted_out')
                       || jsonb_build_object('id', t.id, 'messages', screening_v2.whatsapp_thread_messages(t.id))
                       order by t.created_at, t.id)
        from screening_v2.whatsapp_threads t
       where t.candidate_id = p_candidate_id), '[]'::jsonb),
    'lexy', jsonb_build_object('can_invite', v_code is null, 'code', v_code, 'application_link_id', v_link,
                               -- the title the invite would snapshot for this link
                               'job_title', case when v_link is not null then screening_v2.whatsapp_lexy_link_title(v_link) end));
end;
$$;

-- Screening jobs: the job's open HIKU applications and whether each can be invited. 50 per page,
-- by link id. (AI Interview jobs come from Ashby: a follow-up, R4.)
create or replace function screening_v2.whatsapp_lexy_eligible(
  p_job_mapping_id uuid, p_owner_id uuid, p_cursor text, p_public_booking_on boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_after uuid;
  v_items jsonb;
  v_n     integer;
  v_last  uuid;
begin
  if p_job_mapping_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_cursor is not null then
    if p_cursor !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    v_after := p_cursor::uuid;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'application_link_id', x.id, 'candidate_id', x.candidate_id, 'name', x.name,
           'can_invite', x.code is null, 'code', x.code) order by x.id), '[]'::jsonb),
         count(*), max(x.id::text)::uuid
    into v_items, v_n, v_last
    from (select l.id, l.candidate_id, k.name,
                 screening_v2.whatsapp_lexy_check(l.id, p_public_booking_on, now()) as code
            from screening_v2.ashby_application_links l
            join screening_v2.candidates k on k.id = l.candidate_id
           where l.job_mapping_id = p_job_mapping_id and l.provider = 'ashby' and l.terminal_state is null
             and (p_owner_id is null or k.owner_id = p_owner_id)
             and (v_after is null or l.id > v_after)
           order by l.id
           limit 50) x;
  return jsonb_build_object('status', 'ok', 'items', v_items,
                            'next_cursor', case when v_n = 50 then v_last::text end);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. The four re-declared 0216 functions (0216 body byte for byte plus marked 0222 hunks).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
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
  -- ▼ 0222 lexy dispatch
  -- A Lexy thread: every action but a STOP is Lexy's (a STOP runs the line-wide code below).
  if v_thr.lane = 'lexy' and v_action <> 'stop' then
    return screening_v2.whatsapp_lexy_apply_action(p_thread_id, v_action, p_source, p_at, p_paused,
                                                   p_chat_enabled, p_now);
  end if;
  -- ▲ 0222 lexy dispatch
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
-- §7. Erasure: an erased link's Lexy threads (and everything under them) and invites go at once.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_lexy_on_erased_link()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  delete from screening_v2.whatsapp_threads t
   using screening_v2.whatsapp_lexy_invites i
   where i.application_link_id = new.application_link_id and t.id = i.thread_id;
  delete from screening_v2.whatsapp_lexy_invites where application_link_id = new.application_link_id;
  return null;
end;
$$;

create or replace trigger trg_whatsapp_lexy_erased
  after insert on screening_v2.ashby_erased_application_links
  for each row execute function screening_v2.whatsapp_lexy_on_erased_link();

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: every WhatsApp function is service_role only (0216's loop, run again for the new ones).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch',
                                                          'set_whatsapp_lexy_switch'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
