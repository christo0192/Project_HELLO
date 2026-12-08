-- =====================================================================
-- 0166 — Ashby partner API, part B slice S1: HIKU invitations on /book.
--
-- WHAT THIS IS. Part A (0165) started an R1 browser round at assessment.start.
-- Part B moves the R1 product to the /book channel: assessment.start writes an
-- INVITATION (no round, no capacity hold) and one invitation mail job; the
-- candidate books on /book, where capacity is taken exactly as today. This
-- file stores what that needs and nothing else:
--
--   partner_connections        + company name, invitation lifetime, the
--                                customer's Ashby key (sealed), update pause;
--                                at most one home connection
--   partner_assessments        + channel/origin, the invitation (id,
--                                generation, expiry, address), the booking it
--                                led to, what Ashby was last told
--   partner_mail_outbox        one row per invitation mail (the intent)
--   partner_mail_suppressions  addresses that bounced or complained (HMAC)
--   partner_assessment_closed_code  internal: open, or why closed
--   partner_start_r1_invitation     the start, one transaction
--   partner_r1_bookable             internal: an open partner invitation
--   partner_r1_invitation_match     /book: the typed address vs the invitation
--   partner_r1_person_check         /book: one R1 per partner person
--   partner_mail_claim / _settle / _resend   the mail worker and the operator
--   partner_expire_invitations      closes unused invitations
--   partner_reconcile_book_assessments  links bookings, queues Ashby updates
--   partner_assessment_view         the one read the Ashby update sender needs
--
-- RULINGS (C:\tmp\m042\design-b-rulings.md). R1: an erasure deletes the
-- candidate row, so partner rows cascade with it (candidate_id, and the
-- round id, whose `restrict` would block the erasure's assessments delete;
-- outbox -> assessment). R2: the invitation address is stored on the
-- assessment (`invite_email`); the suppressions keep an HMAC checked under the
-- current and the previous key. R3: two queues, `ashby-partner-mail` and
-- `ashby-partner-update`. R4: NO trigger anywhere; a reconcile pass finds
-- bookings; bookable reads the live booking directly. R5: no India attestation
-- for /book starts (each booking carries the candidate's own confirmation).
-- R7: nothing outside the partner tables is created, altered or replaced:
-- partner_r1_bookable exists here but nothing calls it yet (slice S4).
--
-- NOT HERE: the browser start partner_start_r1_assessment keeps its grant
-- until slice S3 stops calling it. booking_id has no foreign key, because one
-- would put referential-action triggers on r1_meet_bookings (R4).
--
-- PRIVACY. No name, phone, token, link or mail body is stored. The one address
-- kept is `invite_email`, the invitation's recipient (R2), on the assessment
-- row the erasure cascade removes. Every function answers ids, codes, numbers
-- and instants only; none returns an address.
--
-- POSTURE (0165): RLS on, zero policies, nothing for anon, authenticated or
-- public; service_role only. 0001 grants ALL on new tables to service_role by
-- default, so each new table revokes everything from service_role first and
-- then grants exactly what it needs. Every function is SECURITY DEFINER, pins
-- search_path and is executable by service_role only.
--
-- Forward-only and re-runnable: ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT IF
-- EXISTS before ADD CONSTRAINT, CREATE ... IF NOT EXISTS, CREATE OR REPLACE.
-- Every partner table is empty in production, so each constraint swap below
-- touches no row.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. partner_connections: company name, invitation lifetime, Ashby key, pause
-- ═══════════════════════════════════════════════════════════════════════
-- company_display_name: what the invitation mail shows. Operator-set, never from Ashby input.
-- invite_ttl_hours: how long an invitation can be used to book. At most 14 days, because a
--   booking's round may not expire later than 14 days ahead (0163).
-- ashby_key_*: the customer's Ashby key for assessment.update, sealed (AES-256-GCM, slice S6),
--   or 'home_env' (the existing ASHBY_API_KEY, home connection only).
-- updates_paused: stop writes to this customer's Ashby without suspending its starts.

alter table screening_v2.partner_connections
  add column if not exists company_display_name text
    constraint chk_partner_connections_company_name
    check (company_display_name is null or company_display_name ~ '^[A-Za-z0-9][A-Za-z0-9 &.,''()-]{0,79}$'),
  add column if not exists invite_ttl_hours integer not null default 168
    constraint chk_partner_connections_invite_ttl check (invite_ttl_hours between 24 and 336),
  add column if not exists ashby_key_source text not null default 'none'
    constraint chk_partner_connections_key_source check (ashby_key_source in ('none', 'stored', 'home_env')),
  add column if not exists ashby_key_ciphertext text
    constraint chk_partner_connections_key_ct
    check (ashby_key_ciphertext is null
           or (ashby_key_ciphertext ~ '^v1\.[a-z0-9]{1,16}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{8,}$'
               and length(ashby_key_ciphertext) <= 1460)),
  add column if not exists ashby_key_fingerprint text
    constraint chk_partner_connections_key_fp
    check (ashby_key_fingerprint is null or ashby_key_fingerprint ~ '^[a-f0-9]{8}$'),
  add column if not exists ashby_key_set_at timestamptz,
  add column if not exists ashby_key_status text not null default 'unset'
    constraint chk_partner_connections_key_status check (ashby_key_status in ('unset', 'ok', 'invalid')),
  add column if not exists updates_paused boolean not null default false;

alter table screening_v2.partner_connections drop constraint if exists chk_partner_connections_key_shape;
alter table screening_v2.partner_connections add constraint chk_partner_connections_key_shape check (
  (ashby_key_source = 'stored') = (ashby_key_ciphertext is not null and ashby_key_fingerprint is not null)
  and (ashby_key_source <> 'home_env' or is_home)) not valid;
alter table screening_v2.partner_connections validate constraint chk_partner_connections_key_shape;

-- At most one home connection: the home branch adopts the HOME organisation's link rows.
create unique index if not exists uq_partner_connections_home
  on screening_v2.partner_connections (is_home) where is_home;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_assessments: the /book channel and the invitation
-- ═══════════════════════════════════════════════════════════════════════
-- channel 'book': the candidate books on /book; the round is made at booking.
-- origin 'home_link': the home organisation's linked candidate was adopted (no new candidates row).
-- invite_id: the opaque id the /book link carries (never Ashby's assessment id). Partner origin only.
-- invite_expires_at: the end of the booking window (both origins; the home invitation expires too).
-- invite_email: the address the invitation mail goes to (R2): trimmed, lower-cased by the API
--   exactly as /book normalises a typed address. Compared with the typed address on /book.
-- booking_id: the newest booking this invitation led to, written by the reconcile pass. A plain
--   uuid on purpose: a foreign key would add triggers to r1_meet_bookings (R4).
-- reconcile_digest: what the reconcile pass last saw of the booking and round (sha256), so a pass
--   that finds nothing new queues nothing.
-- reconciled_at: when the reconcile pass last looked at the row (every scanned row, changed or
--   not). The pass takes the least recently looked-at rows first, so a bounded pass is a
--   round-robin and no open invitation is starved by newer ones.
-- ashby_view_*, ashby_sent_at: what Ashby was last told (closed code + digest of the body).
-- ashby_failed_at: the last rejected or key-failed send (the update sender waits before retrying).

alter table screening_v2.partner_assessments
  add column if not exists channel text not null default 'browser'
    constraint chk_partner_assessments_channel check (channel in ('browser', 'book')),
  add column if not exists origin text not null default 'partner'
    constraint chk_partner_assessments_origin check (origin in ('partner', 'home_link')),
  add column if not exists invite_id uuid,
  add column if not exists invite_generation integer not null default 1
    constraint chk_partner_assessments_invite_gen check (invite_generation between 1 and 9),
  add column if not exists invite_expires_at timestamptz,
  add column if not exists invite_email text
    constraint chk_partner_assessments_invite_email check (
      invite_email is null
      or (length(invite_email) between 3 and 254
          and position('@' in invite_email) > 1
          and invite_email = btrim(invite_email)
          and invite_email !~ '[A-Z[:space:]]')),
  add column if not exists booking_id uuid,
  add column if not exists reconcile_digest text
    constraint chk_partner_assessments_reconcile_digest
    check (reconcile_digest is null or reconcile_digest ~ '^[a-f0-9]{64}$'),
  add column if not exists reconciled_at timestamptz,
  add column if not exists ashby_view_code text
    constraint chk_partner_assessments_view_code
    check (ashby_view_code is null or ashby_view_code ~ '^[a-z_]{1,48}$'),
  add column if not exists ashby_view_digest text
    constraint chk_partner_assessments_view_digest
    check (ashby_view_digest is null or ashby_view_digest ~ '^[a-f0-9]{64}$'),
  add column if not exists ashby_sent_at timestamptz,
  add column if not exists ashby_failed_at timestamptz;

-- Part A's round rule assumed every active R1 assessment has its round at once. On /book the round
-- is made at booking. Swapped on part A's own (empty) table.
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_r1_round;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_r1_round check (
  product <> 'r1' or state = 'starting' or channel = 'book' or interview_round_id is not null) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_r1_round;

-- A /book invitation always has an address and a deadline; a partner one also its link id.
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_book_invite;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_book_invite check (
  channel <> 'book'
  or (invite_email is not null and invite_expires_at is not null
      and (origin <> 'partner' or invite_id is not null))) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_book_invite;

-- The home invitation is found on /book by the typed address through Ashby: it never has a link id.
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_home_no_invite;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_home_no_invite check (
  origin <> 'home_link' or invite_id is null) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_home_no_invite;

-- R1: an erasure deletes the candidates row (lib/dsar.ts), and before it the candidate's
-- `assessments` rows, which cascade to interview_rounds. Part A's two `restrict` keys would refuse
-- both deletes, so the partner row goes with the candidate and with its round.
alter table screening_v2.partner_assessments drop constraint if exists partner_assessments_candidate_id_fkey;
alter table screening_v2.partner_assessments add constraint partner_assessments_candidate_id_fkey
  foreign key (candidate_id) references screening_v2.candidates(id) on delete cascade not valid;
alter table screening_v2.partner_assessments validate constraint partner_assessments_candidate_id_fkey;
alter table screening_v2.partner_assessments drop constraint if exists partner_assessments_interview_round_id_fkey;
alter table screening_v2.partner_assessments add constraint partner_assessments_interview_round_id_fkey
  foreign key (interview_round_id) references screening_v2.interview_rounds(id) on delete cascade not valid;
alter table screening_v2.partner_assessments validate constraint partner_assessments_interview_round_id_fkey;

create unique index if not exists uq_partner_assessments_invite
  on screening_v2.partner_assessments (invite_id) where invite_id is not null;
create index if not exists idx_partner_assessments_live_expiry
  on screening_v2.partner_assessments (invite_expires_at)
  where state in ('starting', 'active') and channel = 'book';
create index if not exists idx_partner_assessments_booking
  on screening_v2.partner_assessments (booking_id);
-- One R1 per person inside one connection.
create index if not exists idx_partner_assessments_person
  on screening_v2.partner_assessments (connection_id, lower(external_candidate_id));
-- The per-address mail limit counts the outbox through the invitation address.
create index if not exists idx_partner_assessments_invite_email
  on screening_v2.partner_assessments (invite_email) where invite_email is not null;
-- The reconcile pass: /book assessments, least recently reconciled first (round-robin); the
-- open-or-changed-in-48-hours filter reads state and updated_at from the same rows.
create index if not exists idx_partner_assessments_book_reconcile
  on screening_v2.partner_assessments (reconciled_at asc nulls first, id)
  include (state, updated_at)
  where channel = 'book';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_mail_outbox and partner_mail_suppressions
-- ═══════════════════════════════════════════════════════════════════════
-- The outbox row IS the exactly-once intent: written in the start's transaction, `unique
-- (assessment_id, seq)` and seq 1 for the start, so a replayed start can never add a second
-- invitation mail. No recipient, subject or body is stored: the worker renders from the current
-- rows at send time.

create table if not exists screening_v2.partner_mail_outbox (
  id                  uuid primary key default gen_random_uuid(),
  connection_id       uuid not null references screening_v2.partner_connections(id) on delete restrict,
  assessment_id       uuid not null references screening_v2.partner_assessments(id) on delete cascade,
  purpose             text not null,
  seq                 integer not null,
  status              text not null default 'pending',
  attempts            integer not null default 0,
  failure_code        text,
  provider            text,
  provider_message_id text,
  delivery_event      text,
  requested_by        uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  sent_at             timestamptz,
  constraint uq_partner_mail_outbox_seq unique (assessment_id, seq),
  constraint chk_partner_mail_outbox_purpose check (purpose in ('invite', 'resend')),
  constraint chk_partner_mail_outbox_seq check (seq between 1 and 4 and (purpose = 'invite') = (seq = 1)),
  constraint chk_partner_mail_outbox_status check (
    status in ('pending', 'sending', 'sent', 'failed', 'suppressed', 'skipped')),
  constraint chk_partner_mail_outbox_attempts check (attempts between 0 and 10),
  constraint chk_partner_mail_outbox_failure check (failure_code is null or failure_code ~ '^[a-z_]{1,48}$'),
  constraint chk_partner_mail_outbox_provider check (provider is null or provider in ('resend', 'gmail', 'fake')),
  constraint chk_partner_mail_outbox_msgid check (
    provider_message_id is null or provider_message_id ~ '^[A-Za-z0-9._:@<>-]{1,128}$'),
  constraint chk_partner_mail_outbox_event check (
    delivery_event is null or delivery_event in ('delivered', 'delayed', 'bounced', 'complained')),
  constraint chk_partner_mail_outbox_sent check ((status = 'sent') = (sent_at is not null))
);

comment on table screening_v2.partner_mail_outbox is
  'One HIKU invitation mail (the intent, written in the start''s transaction). Ids, codes and '
  'instants only: no recipient, subject, body or link. Removed with its assessment (erasure).';

create index if not exists idx_partner_mail_outbox_status
  on screening_v2.partner_mail_outbox (status, created_at);
create index if not exists idx_partner_mail_outbox_sent_day
  on screening_v2.partner_mail_outbox (sent_at) where sent_at is not null;
create index if not exists idx_partner_mail_outbox_connection
  on screening_v2.partner_mail_outbox (connection_id);

alter table screening_v2.partner_mail_outbox enable row level security;
revoke all on screening_v2.partner_mail_outbox from public, anon, authenticated;
revoke all on screening_v2.partner_mail_outbox from service_role;
grant select, insert, update on screening_v2.partner_mail_outbox to service_role;

-- Per address (HMAC-SHA256, key HIKU_INVITE_KEY, domain 'hiku:email:v1'), across connections:
-- a hard bounce or a complaint is a property of the address.
create table if not exists screening_v2.partner_mail_suppressions (
  email_hmac  text primary key,
  reason      text not null,
  created_at  timestamptz not null default now(),
  constraint chk_partner_mail_suppressions_hmac check (email_hmac ~ '^[a-f0-9]{64}$'),
  constraint chk_partner_mail_suppressions_reason check (reason in ('bounced', 'complained', 'operator'))
);

comment on table screening_v2.partner_mail_suppressions is
  'Addresses HIKU never mails again (bounced, complained, operator), as the HMAC of the normalised '
  'address only. Checked under the current and the previous key.';

alter table screening_v2.partner_mail_suppressions enable row level security;
revoke all on screening_v2.partner_mail_suppressions from public, anon, authenticated;
revoke all on screening_v2.partner_mail_suppressions from service_role;
grant select, insert, delete on screening_v2.partner_mail_suppressions to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_assessment_closed_code: open, or why closed (internal)
-- ═══════════════════════════════════════════════════════════════════════
-- null = the assessment is open. Otherwise one code:
--   not_found | not_live (already completed/cancelled/failed) | round_completed | round_expired |
--   round_cancelled | invite_expired.
-- /book channel: a live booking keeps it open; a completed round closes it; a running round keeps
-- it open; otherwise the invitation is open until invite_expires_at, and after that it is closed
-- by what its round says (expired, cancelled) or as invite_expired. The round is the round of the
-- newest booking made since the assessment, else the stored one. Browser channel: part A's rule
-- (the round finished). A live booking is read directly (R4), never through booking_id.

create or replace function screening_v2.partner_assessment_closed_code(
  p_assessment_id uuid,
  p_now           timestamptz
) returns text
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_round   uuid;
  v_status  text;
begin
  select * into v_a from screening_v2.partner_assessments where id = p_assessment_id;
  if not found then
    return 'not_found';
  end if;
  if v_a.state not in ('starting', 'active') then
    return 'not_live';
  end if;

  if v_a.channel = 'book' then
    if exists (select 1 from screening_v2.r1_meet_bookings b
                where b.candidate_id = v_a.candidate_id
                  and lower(b.ashby_application_id) = lower(v_a.external_application_id)
                  and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')) then
      return null;
    end if;
    select b.round_id into v_round
      from screening_v2.r1_meet_bookings b
     where b.candidate_id = v_a.candidate_id
       and lower(b.ashby_application_id) = lower(v_a.external_application_id)
       and b.created_at >= v_a.created_at
     order by b.created_at desc, b.id desc
     limit 1;
    v_round := coalesce(v_round, v_a.interview_round_id);
    if v_round is not null then
      select r.status into v_status from screening_v2.interview_rounds r where r.id = v_round;
    end if;
    if v_status = 'completed' then
      return 'round_completed';
    end if;
    if v_status = 'in_progress' then
      return null;
    end if;
    if v_a.invite_expires_at > p_now then
      return null;
    end if;
    return case v_status when 'expired' then 'round_expired'
                         when 'cancelled' then 'round_cancelled'
                         else 'invite_expired' end;
  end if;

  if v_a.interview_round_id is not null then
    select r.status into v_status from screening_v2.interview_rounds r where r.id = v_a.interview_round_id;
  end if;
  return case v_status when 'completed' then 'round_completed'
                       when 'expired' then 'round_expired'
                       when 'cancelled' then 'round_cancelled'
                       else null end;
end;
$$;

comment on function screening_v2.partner_assessment_closed_code(uuid, timestamptz) is
  'Internal: null when a partner assessment is open, else why it is closed (not_found, not_live, '
  'round_completed, round_expired, round_cancelled, invite_expired). Reads live bookings directly.';

-- ═══════════════════════════════════════════════════════════════════════
-- 5. partner_start_r1_invitation: the /book start, one transaction
-- ═══════════════════════════════════════════════════════════════════════
-- Called by the API after guards 1 (type) and 2 (application Active) and after it normalised the
-- invitation address exactly as /book does. IN THIS ORDER:
--   0  inputs well formed                                   -> invalid_request
--   (lock) the connection row FOR UPDATE (starts of one connection are serialised)
--      connection sandbox/active                            -> connection_inactive
--   1  type of the connection, active, r1, r1 on for it      -> type_unavailable
--   home connection (is_home):
--      a live link (provider ashby, this application, bound to a candidate, not terminal)
--                                                           -> home_not_imported
--      r1_meet_public_precheck(link candidate, application) (0143): not UUID-shaped
--                                                           -> application_id_unbookable
--      refused with any code but capacity_exhausted          -> that code
--      (capacity is taken at booking; the page then shows the times as full)
--   partner connection:
--      3  any ashby_application_links row for the application -> custom_integration_owns
--         no invitation id                                   -> invalid_request
--         application id not UUID-shaped (bookings need it)  -> application_id_unbookable
--   4  a starting/active row for (connection, application, type): closed
--      (partner_assessment_closed_code) -> settled here and the start goes on;
--      else same digest within 10 minutes -> replay (+ id), else -> already_assessing
--   5  starts today (IST) >= daily_start_cap                 -> daily_cap_reached
--      open assessments >= max_live_assessments             -> live_cap_reached
--   6  p_r1_enabled false                                    -> r1_unavailable
--   (R5: no india_location_attested requirement on this channel)
--   partner connection: another assessment of the same (connection, Ashby candidate) whose candidate
--      has a live booking or a live R1 round                 -> already_scheduled
--      has a completed R1 round or a counted attempt        -> r1_completed
--   the address is suppressed under any key given           -> email_suppressed
--   7  the candidate: home = the link's (adopted); partner = the newest candidate of an earlier
--      assessment of the same (connection, application) with the same address, else a new row
--      (part A's columns). The assessment (active, book), the outbox row (invite, seq 1) and ONE
--      mail job on queue ashby-partner-mail.                -> ok (+ ids, origin, deadline)
-- Writes no round and holds no capacity. Lock order: connection, then partner rows.

create or replace function screening_v2.partner_start_r1_invitation(
  p_connection_id            uuid,
  p_assessment_type_id       uuid,
  p_external_application_id  text,
  p_external_candidate_id    text,
  p_external_job_id          text,
  p_job_name                 text,
  p_request_digest           text,
  p_candidate_name           text,
  p_candidate_email          text,
  p_invite_email             text,
  p_suppression_hmacs        text[],
  p_invite_id                uuid,
  p_r1_enabled               boolean,
  p_now                      timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  c_uuid       constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_conn       screening_v2.partner_connections%rowtype;
  v_type       screening_v2.partner_assessment_types%rowtype;
  v_live       screening_v2.partner_assessments%rowtype;
  v_closed     text;
  v_check      jsonb;
  v_origin     text;
  v_day_start  timestamptz;
  v_started    integer;
  v_open       integer;
  v_candidate  uuid;
  v_assessment uuid := gen_random_uuid();
  v_outbox     uuid := gen_random_uuid();
  v_expires    timestamptz;
begin
  if p_connection_id is null or p_assessment_type_id is null or p_now is null or not isfinite(p_now)
     or p_external_application_id is null or length(p_external_application_id) not between 1 and 256
     or p_external_candidate_id is null or length(p_external_candidate_id) not between 1 and 256
     or p_external_job_id is null or length(p_external_job_id) not between 1 and 256
     or (p_job_name is not null and length(p_job_name) > 200)
     or p_request_digest is null or p_request_digest !~ '^[a-f0-9]{64}$'
     or p_candidate_name is null or length(btrim(p_candidate_name)) not between 1 and 201
     or p_candidate_email is null or length(p_candidate_email) not between 3 and 254
     or position('@' in p_candidate_email) = 0
     or p_invite_email is null or length(p_invite_email) not between 3 and 254
     or position('@' in p_invite_email) <= 1 or p_invite_email <> btrim(p_invite_email)
     or p_invite_email ~ '[A-Z[:space:]]'
     or p_suppression_hmacs is null or cardinality(p_suppression_hmacs) not between 1 and 2
     or exists (select 1 from unnest(p_suppression_hmacs) x(h) where x.h is null or x.h !~ '^[a-f0-9]{64}$')
     or p_r1_enabled is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_conn from screening_v2.partner_connections where id = p_connection_id for update;
  if not found or v_conn.status not in ('sandbox', 'active') then
    return jsonb_build_object('status', 'connection_inactive');
  end if;

  -- 1
  select * into v_type from screening_v2.partner_assessment_types
   where id = p_assessment_type_id and connection_id = p_connection_id;
  if not found or not v_type.active or v_type.product <> 'r1' or not ('r1' = any(v_conn.products)) then
    return jsonb_build_object('status', 'type_unavailable');
  end if;

  if v_conn.is_home then
    v_origin := 'home_link';
    select l.candidate_id into v_candidate
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = p_external_application_id
       and l.candidate_id is not null and l.terminal_state is null;
    if v_candidate is null then
      return jsonb_build_object('status', 'home_not_imported');
    end if;
    v_check := screening_v2.r1_meet_public_precheck(v_candidate, p_external_application_id, p_now);
    if v_check ->> 'status' = 'invalid_request' then
      return jsonb_build_object('status', 'application_id_unbookable');
    end if;
    if v_check ->> 'status' = 'refused' and (v_check ->> 'code') is distinct from 'capacity_exhausted' then
      return jsonb_build_object('status', coalesce(v_check ->> 'code', 'candidate_ineligible'));
    end if;
  else
    v_origin := 'partner';
    -- 3
    if exists (select 1 from screening_v2.ashby_application_links l
                where l.provider = 'ashby' and l.external_application_id = p_external_application_id) then
      return jsonb_build_object('status', 'custom_integration_owns');
    end if;
    if p_invite_id is null then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    if p_external_application_id !~* c_uuid then
      return jsonb_build_object('status', 'application_id_unbookable');
    end if;
  end if;

  -- 4
  select * into v_live from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.external_application_id = p_external_application_id
     and a.assessment_type_id = p_assessment_type_id
     and a.state in ('starting', 'active');
  if found then
    v_closed := screening_v2.partner_assessment_closed_code(v_live.id, p_now);
    if v_closed in ('round_completed', 'round_expired', 'round_cancelled', 'invite_expired') then
      update screening_v2.partner_assessments
         set state = case when v_closed = 'round_completed' then 'completed' else 'cancelled' end,
             cancel_code = case when v_closed = 'round_completed' then null else v_closed end,
             updated_at = p_now
       where id = v_live.id;
    else
      if v_live.request_digest = p_request_digest and v_live.created_at > p_now - interval '10 minutes' then
        return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id);
      end if;
      return jsonb_build_object('status', 'already_assessing');
    end if;
  end if;

  -- 5
  v_day_start := date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  select count(*) into v_started from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id and a.created_at >= v_day_start;
  if v_started >= v_conn.daily_start_cap then
    return jsonb_build_object('status', 'daily_cap_reached');
  end if;
  select count(*) into v_open from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.state in ('starting', 'active')
     and screening_v2.partner_assessment_closed_code(a.id, p_now) is null;
  if v_open >= v_conn.max_live_assessments then
    return jsonb_build_object('status', 'live_cap_reached');
  end if;

  -- 6
  if not p_r1_enabled then
    return jsonb_build_object('status', 'r1_unavailable');
  end if;

  -- One R1 per person inside the connection (partner origin; the home precheck covers the home person).
  if v_origin = 'partner' then
    if exists (
      select 1
        from screening_v2.partner_assessments a
       where a.connection_id = p_connection_id
         and lower(a.external_candidate_id) = lower(p_external_candidate_id)
         and (exists (select 1 from screening_v2.r1_meet_bookings b
                       where b.candidate_id = a.candidate_id
                         and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
              or exists (select 1 from screening_v2.interview_rounds r
                          where r.candidate_id = a.candidate_id and r.kind = 'sales_r1'
                            and (r.status = 'in_progress' or (r.status = 'invited' and r.expires_at > p_now))))
    ) then
      return jsonb_build_object('status', 'already_scheduled');
    end if;
    if exists (
      select 1
        from screening_v2.partner_assessments a
        join screening_v2.interview_rounds r on r.candidate_id = a.candidate_id
       where a.connection_id = p_connection_id
         and lower(a.external_candidate_id) = lower(p_external_candidate_id)
         and r.kind = 'sales_r1'
         and (r.status = 'completed' or r.attempts_counted > 0)
    ) then
      return jsonb_build_object('status', 'r1_completed');
    end if;
  end if;

  if exists (select 1 from screening_v2.partner_mail_suppressions s
              where s.email_hmac = any (p_suppression_hmacs)) then
    return jsonb_build_object('status', 'email_suppressed');
  end if;

  -- 7
  v_expires := p_now + make_interval(hours => v_conn.invite_ttl_hours);
  begin
    if v_origin = 'partner' then
      v_candidate := null;
      select a.candidate_id into v_candidate
        from screening_v2.partner_assessments a
        join screening_v2.candidates c on c.id = a.candidate_id
       where a.connection_id = p_connection_id
         and a.external_application_id = p_external_application_id
         and a.origin = 'partner'
         and c.ats_source = 'ashby_partner'
         and c.email is not null
         and lower(btrim(c.email)) = lower(btrim(p_candidate_email))
       order by a.created_at desc, a.id desc
       limit 1;
      if v_candidate is null then
        insert into screening_v2.candidates (
          role_id, owner_id, resume_id, name, email, phone_raw, phone_e164, phone_valid,
          status, consent_source, consent_at, ats_source, ats_external_id, created_at, updated_at)
        values (
          v_type.role_id, null, null, btrim(p_candidate_name), btrim(p_candidate_email), null, null, false,
          'new', null, null, 'ashby_partner', p_external_candidate_id, p_now, p_now)
        returning id into v_candidate;
      end if;
    end if;

    insert into screening_v2.partner_assessments (
      id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id,
      external_job_id, job_name, request_digest, candidate_id, state, channel, origin,
      invite_id, invite_generation, invite_expires_at, invite_email, created_at, updated_at)
    values (
      v_assessment, p_connection_id, p_assessment_type_id, 'r1', p_external_application_id,
      p_external_candidate_id, p_external_job_id, p_job_name, p_request_digest, v_candidate, 'active', 'book',
      v_origin, case when v_origin = 'partner' then p_invite_id end, 1, v_expires, p_invite_email,
      p_now, p_now);

    insert into screening_v2.partner_mail_outbox (id, connection_id, assessment_id, purpose, seq, created_at, updated_at)
    values (v_outbox, p_connection_id, v_assessment, 'invite', 1, p_now, p_now);

    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-mail', jsonb_build_object('kind', 'mail', 'outbox_id', v_outbox),
            'ashby-partner:mail:' || v_outbox::text, 6)
    on conflict do nothing;
  exception
    when unique_violation then
      -- Defensive: the connection lock and check 4 make this unreachable (or a reused invite id).
      return jsonb_build_object('status', 'already_assessing');
  end;

  return jsonb_build_object(
    'status', 'ok',
    'assessment_id', v_assessment,
    'candidate_id', v_candidate,
    'origin', v_origin,
    'outbox_id', v_outbox,
    'invite_expires_at', v_expires);
end;
$$;

comment on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz) is
  'Ashby partner API assessment.start for R1 on /book (M042 part B): the guards under the connection '
  'row lock, the home precheck or the partner guards, one R1 per person, the suppression check, '
  'then the assessment (adopted, reused or new candidate), the invitation outbox row and one '
  'ashby-partner-mail job. No round, no capacity hold. Ids and codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 6. partner_r1_bookable: an open partner invitation for this candidate and application
-- ═══════════════════════════════════════════════════════════════════════
-- Slice S4 makes r1_meet_public_refusal accept a candidate without an Ashby link when this is
-- true; nothing calls it before then. True when ONE /book assessment of partner origin is active
-- for exactly this candidate and application (case ignored), its connection is sandbox/active with
-- r1 on, the candidate is a partner candidate, and either the invitation is unexpired or a live
-- booking exists (read directly, R4).

create or replace function screening_v2.partner_r1_bookable(
  p_candidate_id    uuid,
  p_application_id  text,
  p_now             timestamptz
) returns boolean
language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select coalesce(p_candidate_id is not null and p_application_id is not null and p_now is not null
    and exists (
      select 1
        from screening_v2.partner_assessments a
        join screening_v2.partner_connections pc on pc.id = a.connection_id
        join screening_v2.candidates c on c.id = a.candidate_id
       where a.candidate_id = p_candidate_id
         and lower(a.external_application_id) = lower(p_application_id)
         and a.origin = 'partner'
         and a.channel = 'book'
         and a.state = 'active'
         and pc.status in ('sandbox', 'active')
         and 'r1' = any (pc.products)
         and c.ats_source = 'ashby_partner'
         and (a.invite_expires_at > p_now
              or exists (select 1 from screening_v2.r1_meet_bookings b
                          where b.candidate_id = a.candidate_id
                            and lower(b.ashby_application_id) = lower(a.external_application_id)
                            and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining',
                                             'human_present', 'in_call')))), false)
$$;

comment on function screening_v2.partner_r1_bookable(uuid, text, timestamptz) is
  'Internal (for the slice S4 hunk in the public booking refusal): an open partner /book invitation '
  'exists for this candidate and application. Reads a live booking directly, never booking_id.';

-- ═══════════════════════════════════════════════════════════════════════
-- 7. partner_r1_invitation_match: the typed address against ONE invitation
-- ═══════════════════════════════════════════════════════════════════════
-- The API has already verified the token's MAC. The typed address arrives normalised exactly as
-- /book normalises it; it must equal invite_email (the owner's "email id check"). Answers
-- ok (+candidate_id, application_id) | already_booked | not_found (one code for everything else) |
-- invalid_request. Writes nothing.

create or replace function screening_v2.partner_r1_invitation_match(
  p_invite_id    uuid,
  p_generation   integer,
  p_invite_email text,
  p_now          timestamptz
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a screening_v2.partner_assessments%rowtype;
begin
  if p_invite_id is null or p_generation is null or p_generation not between 1 and 9
     or p_invite_email is null or length(p_invite_email) not between 3 and 254
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments where invite_id = p_invite_id;
  if not found
     or v_a.invite_generation <> p_generation
     or v_a.invite_email is distinct from p_invite_email
     or v_a.state <> 'active' or v_a.channel <> 'book' or v_a.origin <> 'partner'
     or not screening_v2.partner_r1_bookable(v_a.candidate_id, v_a.external_application_id, p_now) then
    return jsonb_build_object('status', 'not_found');
  end if;
  if exists (select 1 from screening_v2.r1_meet_bookings b
              where b.candidate_id = v_a.candidate_id
                and lower(b.ashby_application_id) = lower(v_a.external_application_id)
                and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')) then
    return jsonb_build_object('status', 'already_booked');
  end if;
  return jsonb_build_object('status', 'ok', 'candidate_id', v_a.candidate_id,
                            'application_id', v_a.external_application_id);
end;
$$;

comment on function screening_v2.partner_r1_invitation_match(uuid, integer, text, timestamptz) is
  '/book partner branch: one invitation by its id, the generation and the typed (normalised) '
  'address; ok with the candidate and application, already_booked, or not_found. Writes nothing.';

-- ═══════════════════════════════════════════════════════════════════════
-- 8. partner_r1_person_check: 0153's person check for a partner candidate
-- ═══════════════════════════════════════════════════════════════════════
-- A partner candidate has no Ashby link, so 0153 cannot see its person. The person here is every
-- candidate of a partner assessment with the same (connection, Ashby candidate id, case ignored).
-- Same answer shape as r1_meet_public_person_check: eligible | refused (+code) | invalid_request
-- (+field). As in 0153, the live and the done checks read the person's OTHER candidates; this
-- candidate's own booking and round are r1_meet_public_refusal's, which runs right after.

create or replace function screening_v2.partner_r1_person_check(
  p_candidate_id uuid,
  p_now          timestamptz default now()
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_people uuid[];
begin
  if p_candidate_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'candidate_id');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;
  if not exists (select 1 from screening_v2.partner_assessments a
                  where a.candidate_id = p_candidate_id and a.origin = 'partner') then
    return jsonb_build_object('status', 'refused', 'code', 'application_unknown');
  end if;
  v_people := array(
    select distinct a2.candidate_id
      from screening_v2.partner_assessments a
      join screening_v2.partner_assessments a2
        on a2.connection_id = a.connection_id
       and lower(a2.external_candidate_id) = lower(a.external_candidate_id)
       and a2.origin = 'partner'
     where a.candidate_id = p_candidate_id and a.origin = 'partner');
  v_people := array_append(v_people, p_candidate_id);

  if exists (select 1 from screening_v2.data_subject_requests d
              where d.candidate_id = any (v_people)
                and d.request_type in ('correct', 'restrict', 'delete')
                and d.request_status in ('pending', 'in_progress', 'fulfilled')) then
    return jsonb_build_object('status', 'refused', 'code', 'dsar_hold');
  end if;
  if exists (select 1 from screening_v2.candidates c
              where c.id = any (v_people) and c.decision_use_blocked_at is not null) then
    return jsonb_build_object('status', 'refused', 'code', 'candidate_ineligible');
  end if;
  if exists (select 1 from screening_v2.r1_meet_bookings b
              where b.candidate_id = any (v_people) and b.candidate_id <> p_candidate_id
                and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
     or exists (select 1 from screening_v2.interview_rounds r
                 where r.candidate_id = any (v_people) and r.candidate_id <> p_candidate_id
                   and r.kind = 'sales_r1'
                   and (r.status = 'in_progress' or (r.status = 'invited' and r.expires_at > p_now))) then
    return jsonb_build_object('status', 'refused', 'code', 'already_booked');
  end if;
  if exists (select 1 from screening_v2.interview_rounds r
              where r.candidate_id = any (v_people) and r.candidate_id <> p_candidate_id
                and r.kind = 'sales_r1'
                and (r.status = 'completed' or r.attempts_counted > 0)) then
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
  end if;
  return jsonb_build_object('status', 'eligible');
end;
$$;

comment on function screening_v2.partner_r1_person_check(uuid, timestamptz) is
  '/book partner branch: the 0153 person rules for a partner candidate without Ashby links (DSAR '
  'hold, decision block, a live or done R1 on another candidate of the same connection person).';

-- ═══════════════════════════════════════════════════════════════════════
-- 9. The mail worker: claim, settle; the operator's resend
-- ═══════════════════════════════════════════════════════════════════════
-- claim: pending (or a sending row younger than 20 hours, a crashed attempt) -> sending,
--   attempts + 1. A sending row older than 20 hours is not re-sent: failed outcome_unknown (the
--   operator checks the provider log). An assessment no longer open -> skipped. Ten attempts ->
--   failed retry_exhausted. Answers ids, codes, numbers and instants only, plus the two counts
--   the worker's limits need: mails sent to this invitation address in the last 24 hours, and
--   mails sent today (IST) across every connection.
-- settle: sending -> sent (provider + message id) | failed (code) | suppressed, and one update job
--   (Ashby shows "Invitation emailed" or "could not be sent").

create or replace function screening_v2.partner_mail_claim(
  p_outbox_id uuid,
  p_now       timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_o        screening_v2.partner_mail_outbox%rowtype;
  v_a        screening_v2.partner_assessments%rowtype;
  v_closed   text;
  v_address  integer;
  v_today    integer;
begin
  if p_outbox_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_o from screening_v2.partner_mail_outbox where id = p_outbox_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_o.status = 'sending' and v_o.updated_at <= p_now - interval '20 hours' then
    update screening_v2.partner_mail_outbox
       set status = 'failed', failure_code = 'outcome_unknown', updated_at = p_now
     where id = v_o.id;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_o.assessment_id),
            'ashby-partner:update:' || v_o.assessment_id::text, 8)
    on conflict do nothing;
    return jsonb_build_object('status', 'outcome_unknown');
  end if;
  if v_o.status not in ('pending', 'sending') then
    return jsonb_build_object('status', 'already_settled', 'outbox_status', v_o.status);
  end if;

  select * into v_a from screening_v2.partner_assessments where id = v_o.assessment_id;
  v_closed := screening_v2.partner_assessment_closed_code(v_o.assessment_id, p_now);
  if v_closed is not null then
    update screening_v2.partner_mail_outbox set status = 'skipped', updated_at = p_now where id = v_o.id;
    return jsonb_build_object('status', 'skipped');
  end if;
  if v_o.attempts >= 10 then
    update screening_v2.partner_mail_outbox
       set status = 'failed', failure_code = 'retry_exhausted', updated_at = p_now
     where id = v_o.id;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_o.assessment_id),
            'ashby-partner:update:' || v_o.assessment_id::text, 8)
    on conflict do nothing;
    return jsonb_build_object('status', 'retry_exhausted');
  end if;

  select count(*) into v_address
    from screening_v2.partner_mail_outbox o
    join screening_v2.partner_assessments a on a.id = o.assessment_id
   where a.invite_email = v_a.invite_email
     and o.sent_at > p_now - interval '24 hours';
  select count(*) into v_today
    from screening_v2.partner_mail_outbox o
   where o.sent_at >= date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';

  update screening_v2.partner_mail_outbox
     set status = 'sending', attempts = attempts + 1, updated_at = p_now
   where id = v_o.id;

  return jsonb_build_object(
    'status', 'ok',
    'outbox_id', v_o.id,
    'assessment_id', v_o.assessment_id,
    'connection_id', v_o.connection_id,
    'purpose', v_o.purpose,
    'seq', v_o.seq,
    'attempts', v_o.attempts + 1,
    'origin', v_a.origin,
    'invite_generation', v_a.invite_generation,
    'invite_expires_at', v_a.invite_expires_at,
    'address_sent_24h', v_address,
    'sent_today_ist', v_today);
end;
$$;

comment on function screening_v2.partner_mail_claim(uuid, timestamptz) is
  'HIKU mail worker: claim one invitation mail (pending, or a crashed send younger than 20 h). '
  'Skips a closed assessment; ids, codes and counts only.';

create or replace function screening_v2.partner_mail_settle(
  p_outbox_id    uuid,
  p_status       text,
  p_failure_code text,
  p_provider     text,
  p_message_id   text,
  p_now          timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_o screening_v2.partner_mail_outbox%rowtype;
begin
  if p_outbox_id is null or p_now is null or not isfinite(p_now)
     or p_status is null or p_status not in ('sent', 'failed', 'suppressed')
     or (p_failure_code is not null and p_failure_code !~ '^[a-z_]{1,48}$')
     or (p_provider is not null and p_provider not in ('resend', 'gmail', 'fake'))
     or (p_message_id is not null and p_message_id !~ '^[A-Za-z0-9._:@<>-]{1,128}$')
     or (p_status = 'sent' and (p_provider is null or p_message_id is null or p_failure_code is not null))
     or (p_status = 'failed' and p_failure_code is null) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_o from screening_v2.partner_mail_outbox where id = p_outbox_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_o.status <> 'sending' then
    return jsonb_build_object('status', 'not_sending', 'outbox_status', v_o.status);
  end if;
  update screening_v2.partner_mail_outbox
     set status = p_status,
         failure_code = case when p_status = 'sent' then null else p_failure_code end,
         provider = coalesce(p_provider, provider),
         provider_message_id = case when p_status = 'sent' then p_message_id else provider_message_id end,
         sent_at = case when p_status = 'sent' then p_now else null end,
         updated_at = p_now
   where id = v_o.id;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_o.assessment_id),
          'ashby-partner:update:' || v_o.assessment_id::text, 8)
  on conflict do nothing;
  return jsonb_build_object('status', 'ok', 'outbox_status', p_status);
end;
$$;

comment on function screening_v2.partner_mail_settle(uuid, text, text, text, text, timestamptz) is
  'HIKU mail worker: sending -> sent | failed | suppressed (closed transitions only), and one '
  'ashby-partner-update job for the assessment.';

-- resend (operator CLI): the assessment is a /book assessment and open, fewer than 4 mails, the
-- last one not pending or sending. p_rotate (partner origin only) bumps invite_generation, so the
-- earlier link stops working. A new outbox row (resend, next seq) and its mail job.
-- Lock order: connection, then the assessment (the start's order).

create or replace function screening_v2.partner_mail_resend(
  p_assessment_id uuid,
  p_requested_by  uuid,
  p_rotate        boolean,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_conn   uuid;
  v_a      screening_v2.partner_assessments%rowtype;
  v_last   text;
  v_count  integer;
  v_outbox uuid := gen_random_uuid();
  v_gen    integer;
begin
  if p_assessment_id is null or p_requested_by is null or p_rotate is null
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select a.connection_id into v_conn from screening_v2.partner_assessments a where a.id = p_assessment_id;
  if v_conn is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  perform 1 from screening_v2.partner_connections where id = v_conn for update;
  select * into v_a from screening_v2.partner_assessments where id = p_assessment_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_a.channel <> 'book' then
    return jsonb_build_object('status', 'not_book');
  end if;
  if screening_v2.partner_assessment_closed_code(v_a.id, p_now) is not null then
    return jsonb_build_object('status', 'assessment_closed');
  end if;
  select count(*) into v_count from screening_v2.partner_mail_outbox o where o.assessment_id = v_a.id;
  if v_count >= 4 then
    return jsonb_build_object('status', 'mail_limit_reached');
  end if;
  select o.status into v_last from screening_v2.partner_mail_outbox o
   where o.assessment_id = v_a.id order by o.seq desc limit 1;
  if v_last in ('pending', 'sending') then
    return jsonb_build_object('status', 'mail_in_flight');
  end if;
  v_gen := v_a.invite_generation;
  if p_rotate then
    if v_a.origin <> 'partner' then
      return jsonb_build_object('status', 'rotate_unavailable');
    end if;
    if v_gen >= 9 then
      return jsonb_build_object('status', 'rotate_limit_reached');
    end if;
    v_gen := v_gen + 1;
    update screening_v2.partner_assessments
       set invite_generation = v_gen, updated_at = p_now
     where id = v_a.id;
  end if;
  insert into screening_v2.partner_mail_outbox
    (id, connection_id, assessment_id, purpose, seq, requested_by, created_at, updated_at)
  values (v_outbox, v_a.connection_id, v_a.id, 'resend',
          (select coalesce(max(o.seq), 0) + 1 from screening_v2.partner_mail_outbox o where o.assessment_id = v_a.id),
          p_requested_by, p_now, p_now);
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('ashby-partner-mail', jsonb_build_object('kind', 'mail', 'outbox_id', v_outbox),
          'ashby-partner:mail:' || v_outbox::text, 6)
  on conflict do nothing;
  return jsonb_build_object('status', 'ok', 'outbox_id', v_outbox, 'invite_generation', v_gen);
end;
$$;

comment on function screening_v2.partner_mail_resend(uuid, uuid, boolean, timestamptz) is
  'Operator resend of a HIKU invitation (at most 4 mails per assessment, none in flight); '
  'p_rotate bumps the invitation generation (partner origin) so the earlier link stops working.';

-- ═══════════════════════════════════════════════════════════════════════
-- 10. partner_expire_invitations: close unused invitations
-- ═══════════════════════════════════════════════════════════════════════
-- Open /book assessments past invite_expires_at whose closed code says expired or cancelled
-- (no live booking, no running round): state cancelled with that code, and one update job
-- (Ashby: "Invitation expired"). A completed round is left to the update sender, which reports the
-- result. Bounded by p_limit; skips rows another session holds. Counts only.

create or replace function screening_v2.partner_expire_invitations(
  p_now   timestamptz default now(),
  p_limit integer default 100
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_id     uuid;
  v_code   text;
  v_closed integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_id in
    select a.id from screening_v2.partner_assessments a
     where a.channel = 'book' and a.state in ('starting', 'active') and a.invite_expires_at <= p_now
       and screening_v2.partner_assessment_closed_code(a.id, p_now) in ('invite_expired', 'round_expired', 'round_cancelled')
     order by a.invite_expires_at, a.id
     limit p_limit
     for update skip locked
  loop
    v_code := screening_v2.partner_assessment_closed_code(v_id, p_now);
    continue when v_code is null or v_code not in ('invite_expired', 'round_expired', 'round_cancelled');
    update screening_v2.partner_assessments
       set state = 'cancelled', cancel_code = v_code, updated_at = p_now
     where id = v_id;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_id),
            'ashby-partner:update:' || v_id::text, 8)
    on conflict do nothing;
    v_closed := v_closed + 1;
  end loop;
  return jsonb_build_object('status', 'ok', 'closed', v_closed);
end;
$$;

comment on function screening_v2.partner_expire_invitations(timestamptz, integer) is
  'Partner maintenance: closes open /book invitations past their deadline (no live booking, no '
  'running round) and queues one ashby-partner-update job each. Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 11. partner_reconcile_book_assessments: bookings -> assessments (R4)
-- ═══════════════════════════════════════════════════════════════════════
-- Runs every 60 seconds in the partner runtime instead of a trigger. For each /book assessment that
-- is open or changed in the last 48 hours: the newest booking made since it was created, by
-- candidate_id and lower(ashby_application_id); store booking_id and interview_round_id; and queue
-- ONE ashby-partner-update job (dedup 'ashby-partner:update:<id>') when what it sees of the booking
-- and round differs from the last pass (reconcile_digest). Nothing seen yet (no booking) is the
-- null digest, so a fresh invitation queues nothing, and a second pass with nothing changed is a
-- no-op. Bounded by p_limit and taken least recently reconciled first (reconciled_at, nulls
-- first): every scanned row gets reconciled_at = p_now, changed or not, so a bounded pass is a
-- round-robin and an older open invitation is never starved by newer ones. updated_at moves only
-- when something changed. Skips rows another session holds. Counts only.

create or replace function screening_v2.partner_reconcile_book_assessments(
  p_now   timestamptz default now(),
  p_limit integer default 200
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       record;
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round   screening_v2.interview_rounds%rowtype;
  v_blocked boolean;
  v_digest  text;
  v_round_id uuid;
  v_scanned integer := 0;
  v_linked  integer := 0;
  v_queued  integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_a in
    select a.id, a.candidate_id, a.external_application_id, a.created_at, a.booking_id,
           a.interview_round_id, a.reconcile_digest
      from screening_v2.partner_assessments a
     where a.channel = 'book'
       and (a.state in ('starting', 'active') or a.updated_at >= p_now - interval '48 hours')
     order by a.reconciled_at asc nulls first, a.id
     limit p_limit
     for update skip locked
  loop
    v_scanned := v_scanned + 1;
    -- Every scanned row, before any early exit: the round-robin's clock (updated_at is untouched).
    update screening_v2.partner_assessments set reconciled_at = p_now where id = v_a.id;
    select b.* into v_booking
      from screening_v2.r1_meet_bookings b
     where b.candidate_id = v_a.candidate_id
       and lower(b.ashby_application_id) = lower(v_a.external_application_id)
       and b.created_at >= v_a.created_at
     order by b.created_at desc, b.id desc
     limit 1;
    if v_booking.id is null then
      continue;
    end if;
    v_round_id := coalesce(v_booking.round_id, v_a.interview_round_id);
    -- Always run: no row resets v_round to nulls (it is reused across the loop).
    select r.* into v_round from screening_v2.interview_rounds r where r.id = v_round_id;
    select c.decision_use_blocked_at is not null into v_blocked
      from screening_v2.candidates c where c.id = v_a.candidate_id;
    v_digest := encode(sha256(convert_to(concat_ws('|',
      v_booking.id::text, v_booking.status, v_booking.start_at::text,
      coalesce(v_round.id::text, '-'), coalesce(v_round.status, '-'),
      coalesce(v_round.assessment_id::text, '-'), coalesce(v_round.attempts_counted::text, '-'),
      coalesce(v_blocked, false)::text), 'UTF8')), 'hex');
    if v_a.booking_id is distinct from v_booking.id or v_a.interview_round_id is distinct from v_round_id then
      v_linked := v_linked + 1;
    end if;
    if v_digest is distinct from v_a.reconcile_digest
       or v_a.booking_id is distinct from v_booking.id
       or v_a.interview_round_id is distinct from v_round_id then
      update screening_v2.partner_assessments
         set booking_id = v_booking.id, interview_round_id = v_round_id,
             reconcile_digest = v_digest, updated_at = p_now
       where id = v_a.id;
      insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
      values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_a.id),
              'ashby-partner:update:' || v_a.id::text, 8)
      on conflict do nothing;
      v_queued := v_queued + 1;
    end if;
  end loop;
  return jsonb_build_object('status', 'ok', 'scanned', v_scanned, 'linked', v_linked, 'queued', v_queued);
end;
$$;

comment on function screening_v2.partner_reconcile_book_assessments(timestamptz, integer) is
  'Partner runtime, every 60 s (R4, instead of triggers): links each open or recently changed '
  '/book assessment to its newest booking and round and queues one ashby-partner-update job when '
  'what it sees changed. Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 12. partner_assessment_view: the one read the Ashby update sender needs
-- ═══════════════════════════════════════════════════════════════════════
-- Scoped to the connection. The assessment, its connection's update settings, the newest mail,
-- the newest booking made since the assessment (read directly), its round, the round's scored
-- assessment in the columns of R1_SHOWN_VERDICT_COLUMNS (lib/r1/verdict.ts) and the candidate's
-- decision block. Ids, codes, numbers and instants only: no address, name or link.

create or replace function screening_v2.partner_assessment_view(
  p_connection_id uuid,
  p_assessment_id uuid
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_conn    screening_v2.partner_connections%rowtype;
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round   screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_mail    jsonb;
  v_verdict jsonb;
  v_blocked timestamptz;
begin
  if p_connection_id is null or p_assessment_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_conn from screening_v2.partner_connections where id = v_a.connection_id;

  select jsonb_build_object('seq', o.seq, 'purpose', o.purpose, 'status', o.status,
                            'failure_code', o.failure_code, 'delivery_event', o.delivery_event,
                            'sent_at', o.sent_at)
    into v_mail
    from screening_v2.partner_mail_outbox o
   where o.assessment_id = v_a.id
   order by o.seq desc limit 1;

  if v_a.channel = 'book' then
    select b.* into v_booking
      from screening_v2.r1_meet_bookings b
     where b.candidate_id = v_a.candidate_id
       and lower(b.ashby_application_id) = lower(v_a.external_application_id)
       and b.created_at >= v_a.created_at
     order by b.created_at desc, b.id desc
     limit 1;
  end if;
  v_round_id := coalesce(v_booking.round_id, v_a.interview_round_id);
  if v_round_id is not null then
    select r.* into v_round from screening_v2.interview_rounds r where r.id = v_round_id;
  end if;
  if v_round.assessment_id is not null then
    select jsonb_build_object(
             'id', s.id, 'recommendation', s.recommendation, 'overall_score', s.overall_score,
             'r1_outcome', s.raw -> 'r1' ->> 'outcome',
             'r1_scored_recommendation', s.raw -> 'r1' ->> 'scored_recommendation',
             'r1_valid', s.raw -> 'r1' -> 'valid',
             'r1_gate_failures', s.raw -> 'r1' -> 'gate' -> 'failures',
             'r1_runs_agree', s.raw -> 'r1' -> 'agreement' -> 'runs_agree',
             'r1_qualifying_turns', s.raw -> 'r1' -> 'administration_quality' -> 'counts' -> 'qualifyingTurns')
      into v_verdict
      from screening_v2.assessments s where s.id = v_round.assessment_id;
  end if;
  select c.decision_use_blocked_at into v_blocked from screening_v2.candidates c where c.id = v_a.candidate_id;

  return jsonb_build_object(
    'status', 'ok',
    'assessment', jsonb_build_object(
      'id', v_a.id, 'state', v_a.state, 'cancel_code', v_a.cancel_code, 'product', v_a.product,
      'channel', v_a.channel, 'origin', v_a.origin, 'candidate_id', v_a.candidate_id,
      'invite_generation', v_a.invite_generation, 'invite_expires_at', v_a.invite_expires_at,
      'interview_round_id', v_round_id, 'booking_id', v_booking.id,
      'ashby_view_code', v_a.ashby_view_code, 'ashby_view_digest', v_a.ashby_view_digest,
      'ashby_sent_at', v_a.ashby_sent_at, 'ashby_failed_at', v_a.ashby_failed_at,
      'created_at', v_a.created_at, 'updated_at', v_a.updated_at),
    'connection', jsonb_build_object(
      'id', v_conn.id, 'status', v_conn.status, 'is_home', v_conn.is_home,
      'ashby_key_source', v_conn.ashby_key_source, 'ashby_key_status', v_conn.ashby_key_status,
      'updates_paused', v_conn.updates_paused),
    'mail', v_mail,
    'booking', case when v_booking.id is null then null else jsonb_build_object(
      'id', v_booking.id, 'status', v_booking.status, 'reason', v_booking.reason,
      'start_at', v_booking.start_at, 'end_at', v_booking.end_at) end,
    'round', case when v_round.id is null then null else jsonb_build_object(
      'id', v_round.id, 'status', v_round.status, 'attempts_counted', v_round.attempts_counted,
      'attempts_allowed', v_round.attempts_allowed, 'assessment_id', v_round.assessment_id,
      'expires_at', v_round.expires_at) end,
    'verdict', v_verdict,
    'decision_use_blocked_at', v_blocked);
end;
$$;

comment on function screening_v2.partner_assessment_view(uuid, uuid) is
  'Ashby update sender: one connection-scoped read of an assessment with its connection settings, '
  'newest mail, booking, round, shown-verdict columns and decision block. Ids, codes, numbers and '
  'instants only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 13. Function privileges: service_role only
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.partner_assessment_closed_code(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_assessment_closed_code(uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_r1_bookable(uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_r1_bookable(uuid, text, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_r1_invitation_match(uuid, integer, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_r1_invitation_match(uuid, integer, text, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_r1_person_check(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_r1_person_check(uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_mail_claim(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_mail_claim(uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_mail_settle(uuid, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_mail_settle(uuid, text, text, text, text, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_mail_resend(uuid, uuid, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_mail_resend(uuid, uuid, boolean, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_expire_invitations(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_expire_invitations(timestamptz, integer)
  to service_role;
revoke all on function screening_v2.partner_reconcile_book_assessments(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_reconcile_book_assessments(timestamptz, integer)
  to service_role;
revoke all on function screening_v2.partner_assessment_view(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_assessment_view(uuid, uuid)
  to service_role;
