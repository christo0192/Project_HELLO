-- =====================================================================
-- 0165 — Ashby partner (marketplace Assessments) API, part A: the foundation.
--
-- WHAT THIS IS. Ashby can list a vendor's assessments inside a customer's
-- interview plan and call the vendor to start and cancel them
-- (developers.ashbyhq.com: assessment.list, assessment.start,
-- assessment.cancel). This file stores what that partner API needs for ONE
-- product, the R1 browser interview ("mock call"), and nothing else:
--
--   partner_connections       one row per Ashby customer (the "connection")
--   partner_api_keys          the keys that customer pastes into Ashby; only
--                             the public key id and the SHA-256 of the secret
--   partner_assessment_types  what assessment.list offers that customer
--   partner_assessments       one row per started assessment
--   partner_request_log       one row per partner request: closed codes only
--   partner_start_r1_assessment(...)  the start, as ONE transaction
--
-- DARK. The API routes answer 404 unless ASHBY_PARTNER_ENABLED=true, and no
-- row exists until an operator creates one with the admin script. Nothing in
-- this file changes an existing table, function, trigger or policy: the
-- custom Ashby integration (ashby_* tables, 0029 onwards) is untouched.
--
-- TENANCY. Every partner table carries connection_id, and the API reaches
-- each row only through the connection its key belongs to.
--
-- PRIVACY. No table here holds a name, an email, a phone number, a token, a
-- request body or a header. The candidate's name and email go only into the
-- existing `candidates` row (the place every other intake puts them). The
-- join link's token is stored only as the digest r1_send_round already keeps
-- on interview_rounds. The request log keeps a salted hash of the caller's
-- IP, never the IP.
--
-- POSTURE (0029 / 0164): RLS on, zero policies, no grant to anon,
-- authenticated or public; service_role only. The one SECURITY DEFINER
-- function pins search_path and is executable by service_role only.
--
-- Forward-only and re-runnable: guarded CREATE IF NOT EXISTS, CREATE OR
-- REPLACE functions, DROP TRIGGER IF EXISTS before CREATE TRIGGER.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. partner_connections — one Ashby customer
-- ═══════════════════════════════════════════════════════════════════════
-- `label` is an operator's non-personal name for the customer.
-- `products` is what the operator has switched on for this customer; the
-- API also needs the product in ASHBY_PARTNER_PRODUCTS.
-- `max_live_assessments` bounds this connection's assessments whose R1 round
-- is still waiting or running. Every R1 start reserves a capacity hold out of
-- the ONE global monthly R1 budget (r1_send_round) for up to 72 hours, so
-- without this a key holder could fill the budget the home company's own
-- staff sends draw on. Enforced inside the start function, under the same lock.
-- `daily_start_cap` bounds starts per IST day; enforced inside the start
-- function under the connection's row lock.
-- `india_location_attested`: the R1 staff route refuses unless the sender
-- attests the candidate is in India (routes/r1.ts). Ashby sends no location,
-- so it is a per-customer term the operator sets with an explicit flag; the
-- two columns beside it record who set it and when. While false, every R1
-- start for the connection is refused.
-- `service_user_id` is the `created_by` of the rounds this connection starts
-- (interview_rounds.created_by is a plain uuid).

create table if not exists screening_v2.partner_connections (
  id                         uuid primary key default gen_random_uuid(),
  provider                   text not null default 'ashby',
  label                      text not null,
  status                     text not null default 'sandbox',
  is_home                    boolean not null default false,
  products                   text[] not null default '{}'::text[],
  daily_start_cap            integer not null default 20,
  max_live_assessments       integer not null default 5,
  india_location_attested    boolean not null default false,
  india_location_attested_by uuid,
  india_location_attested_at timestamptz,
  service_user_id            uuid not null,
  version                    integer not null default 1,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  constraint chk_partner_connections_provider check (provider = 'ashby'),
  constraint chk_partner_connections_label check (length(btrim(label)) between 1 and 120),
  constraint chk_partner_connections_status check (status in ('sandbox', 'active', 'suspended', 'revoked')),
  constraint chk_partner_connections_products check (products <@ array['r1', 'phone']::text[]),
  constraint chk_partner_connections_daily_cap check (daily_start_cap between 1 and 500),
  constraint chk_partner_connections_live_cap check (max_live_assessments between 1 and 200),
  constraint chk_partner_connections_attestation check (
    india_location_attested = false
    or (india_location_attested_by is not null and india_location_attested_at is not null)),
  constraint chk_partner_connections_version check (version >= 1)
);

comment on table screening_v2.partner_connections is
  'One Ashby customer of the partner (marketplace Assessments) API. Resolved ONLY from the API key '
  'Ashby sends; every partner query filters by it. No personal data.';
comment on column screening_v2.partner_connections.india_location_attested is
  'The customer attests its R1 candidates are located in India (the R1 rule, routes/r1.ts). Set only '
  'by the operator script with an explicit flag; who and when are recorded beside it and in audit_events.';

alter table screening_v2.partner_connections enable row level security;
revoke all on screening_v2.partner_connections from public, anon, authenticated;
grant select, insert, update, delete on screening_v2.partner_connections to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_api_keys — keys Ashby presents for a connection
-- ═══════════════════════════════════════════════════════════════════════
-- The key handed to the customer is `hlp_<key_id>_<secret>`. Only `key_id`
-- (12 base32 characters, public) and the SHA-256 of the secret are stored;
-- the secret is shown once by the admin script and never again. At most two
-- ACTIVE keys per connection (rotation: add the new one, revoke the old one).
-- A revoked key never becomes active again, and the id and digest of a key
-- never change.

create table if not exists screening_v2.partner_api_keys (
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid not null references screening_v2.partner_connections(id) on delete restrict,
  key_id         text not null,
  secret_sha256  text not null,
  status         text not null default 'active',
  label          text,
  created_at     timestamptz not null default now(),
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  constraint uq_partner_api_keys_key_id unique (key_id),
  constraint chk_partner_api_keys_key_id check (key_id ~ '^[a-z2-7]{12}$'),
  constraint chk_partner_api_keys_secret check (secret_sha256 ~ '^[a-f0-9]{64}$'),
  constraint chk_partner_api_keys_status check (status in ('active', 'revoked')),
  constraint chk_partner_api_keys_revoked check ((status = 'revoked') = (revoked_at is not null)),
  constraint chk_partner_api_keys_label check (label is null or length(label) between 1 and 120)
);

comment on table screening_v2.partner_api_keys is
  'Partner API keys: the public key id and the SHA-256 of the secret only. At most two active per '
  'connection (trg_partner_api_keys_guard).';

create index if not exists idx_partner_api_keys_connection
  on screening_v2.partner_api_keys (connection_id, status);

alter table screening_v2.partner_api_keys enable row level security;
revoke all on screening_v2.partner_api_keys from public, anon, authenticated;
grant select, insert, update, delete on screening_v2.partner_api_keys to service_role;

create or replace function screening_v2.partner_api_keys_guard()
returns trigger language plpgsql set search_path = pg_catalog, screening_v2 as $$
begin
  if tg_op = 'UPDATE' then
    if new.key_id is distinct from old.key_id
       or new.secret_sha256 is distinct from old.secret_sha256
       or new.connection_id is distinct from old.connection_id then
      raise exception 'partner_api_keys: key_id, secret_sha256 and connection_id never change'
        using errcode = 'check_violation';
    end if;
    if old.status = 'revoked' and new.status <> 'revoked' then
      raise exception 'partner_api_keys: a revoked key stays revoked' using errcode = 'check_violation';
    end if;
  end if;
  if new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') then
    -- The connection row lock serialises two concurrent key creations.
    perform 1 from screening_v2.partner_connections where id = new.connection_id for update;
    if (select count(*) from screening_v2.partner_api_keys k
         where k.connection_id = new.connection_id and k.status = 'active' and k.id <> new.id) >= 2 then
      raise exception 'partner_api_keys: at most two active keys per connection'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function screening_v2.partner_api_keys_guard() from public, anon, authenticated;

drop trigger if exists trg_partner_api_keys_guard on screening_v2.partner_api_keys;
create trigger trg_partner_api_keys_guard
  before insert or update on screening_v2.partner_api_keys
  for each row execute function screening_v2.partner_api_keys_guard();

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_assessment_types — what assessment.list offers a connection
-- ═══════════════════════════════════════════════════════════════════════
-- The id IS Ashby's `assessment_type_id` (a UUID, as Ashby requires).

create table if not exists screening_v2.partner_assessment_types (
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid not null references screening_v2.partner_connections(id) on delete restrict,
  product        text not null,
  role_id        uuid not null references screening_v2.roles(id) on delete restrict,
  name           text not null,
  description    text,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint uq_partner_assessment_types_name unique (connection_id, name),
  constraint chk_partner_assessment_types_product check (product in ('r1', 'phone')),
  constraint chk_partner_assessment_types_name check (length(btrim(name)) between 1 and 80),
  constraint chk_partner_assessment_types_description check (description is null or length(description) <= 500)
);

comment on table screening_v2.partner_assessment_types is
  'The assessment types assessment.list returns to one connection. id = Ashby assessment_type_id.';

create index if not exists idx_partner_assessment_types_connection
  on screening_v2.partner_assessment_types (connection_id, active);
create index if not exists idx_partner_assessment_types_role
  on screening_v2.partner_assessment_types (role_id);

alter table screening_v2.partner_assessment_types enable row level security;
revoke all on screening_v2.partner_assessment_types from public, anon, authenticated;
grant select, insert, update, delete on screening_v2.partner_assessment_types to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_assessments — one started assessment
-- ═══════════════════════════════════════════════════════════════════════
-- The id IS Ashby's `assessment_id`. The three Ashby ids and the job name are
-- the only things kept from Ashby's request (not personal data). The
-- candidate's name and email live in the `candidates` row it points at.
-- `request_digest` is the SHA-256 of the normalised start request: an
-- identical request within 10 minutes replays the first answer.
-- Second start of the same (connection, application, type) while one is
-- starting or active: the partial unique index (the API answers 409).

create table if not exists screening_v2.partner_assessments (
  id                       uuid primary key default gen_random_uuid(),
  connection_id            uuid not null references screening_v2.partner_connections(id) on delete restrict,
  assessment_type_id       uuid not null references screening_v2.partner_assessment_types(id) on delete restrict,
  product                  text not null,
  external_application_id  text not null,
  external_candidate_id    text not null,
  external_job_id          text not null,
  job_name                 text,
  request_digest           text not null,
  candidate_id             uuid not null references screening_v2.candidates(id) on delete restrict,
  interview_round_id       uuid references screening_v2.interview_rounds(id) on delete restrict,
  state                    text not null default 'starting',
  cancel_code              text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  constraint chk_partner_assessments_product check (product in ('r1', 'phone')),
  constraint chk_partner_assessments_app check (length(external_application_id) between 1 and 256),
  constraint chk_partner_assessments_candidate check (length(external_candidate_id) between 1 and 256),
  constraint chk_partner_assessments_job check (length(external_job_id) between 1 and 256),
  constraint chk_partner_assessments_job_name check (job_name is null or length(job_name) <= 200),
  constraint chk_partner_assessments_digest check (request_digest ~ '^[a-f0-9]{64}$'),
  constraint chk_partner_assessments_state check (state in ('starting', 'active', 'completed', 'cancelled', 'failed')),
  constraint chk_partner_assessments_cancel_code check (cancel_code is null or cancel_code ~ '^[a-z_]{1,64}$'),
  constraint chk_partner_assessments_r1_round check (
    product <> 'r1' or state = 'starting' or interview_round_id is not null)
);

comment on table screening_v2.partner_assessments is
  'One assessment Ashby started through the partner API. id = Ashby assessment_id. Opaque Ashby ids, '
  'the job name and closed codes only; the candidate''s contact data is in candidates.';

create unique index if not exists uq_partner_assessments_live
  on screening_v2.partner_assessments (connection_id, external_application_id, assessment_type_id)
  where state in ('starting', 'active');
create index if not exists idx_partner_assessments_connection_created
  on screening_v2.partner_assessments (connection_id, created_at);
create index if not exists idx_partner_assessments_candidate
  on screening_v2.partner_assessments (candidate_id);
create index if not exists idx_partner_assessments_round
  on screening_v2.partner_assessments (interview_round_id);
create index if not exists idx_partner_assessments_type
  on screening_v2.partner_assessments (assessment_type_id);

alter table screening_v2.partner_assessments enable row level security;
revoke all on screening_v2.partner_assessments from public, anon, authenticated;
grant select, insert, update, delete on screening_v2.partner_assessments to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. partner_request_log — one row per partner request, codes only
-- ═══════════════════════════════════════════════════════════════════════
-- No body, no header, no key, no IP: the endpoint, a closed outcome code,
-- the HTTP status and an HMAC of the caller's IP. connection_id is null when
-- the caller did not authenticate.

create table if not exists screening_v2.partner_request_log (
  id             bigint generated always as identity primary key,
  connection_id  uuid references screening_v2.partner_connections(id) on delete set null,
  endpoint       text not null,
  outcome        text not null,
  http_status    integer not null,
  ip_hash        text,
  at             timestamptz not null default now(),
  constraint chk_partner_request_log_endpoint check (
    endpoint in ('assessment.list', 'assessment.start', 'assessment.cancel', 'unknown')),
  constraint chk_partner_request_log_outcome check (outcome ~ '^[a-z_]{1,64}$'),
  constraint chk_partner_request_log_status check (http_status between 100 and 599),
  constraint chk_partner_request_log_ip_hash check (ip_hash is null or ip_hash ~ '^[a-f0-9]{64}$')
);

comment on table screening_v2.partner_request_log is
  'One row per partner API request: endpoint, closed outcome code, HTTP status, salted IP hash. Never '
  'a body, header, key, IP or personal data.';

create index if not exists idx_partner_request_log_connection
  on screening_v2.partner_request_log (connection_id, at);
create index if not exists idx_partner_request_log_at
  on screening_v2.partner_request_log (at);

alter table screening_v2.partner_request_log enable row level security;
revoke all on screening_v2.partner_request_log from public, anon, authenticated;
-- 0001 sets `alter default privileges ... grant all on tables to service_role`, so a new
-- table starts with UPDATE: take everything away first, then grant append and prune only.
revoke all on screening_v2.partner_request_log from service_role;
grant select, insert, delete on screening_v2.partner_request_log to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 6. partner_start_r1_assessment — the R1 start, one transaction
-- ═══════════════════════════════════════════════════════════════════════
-- Called by the API after it validated the request and checked guards 1
-- (type available) and 2 (application Active). Re-checks, IN THIS ORDER:
--   (lock)  the connection row FOR UPDATE: every start of one connection is
--           serialised, so the daily cap and the replay/409 read below
--           cannot be raced by two concurrent starts;
--   0  inputs well formed                       -> invalid_request
--      connection sandbox/active                 -> connection_inactive
--   1  type belongs to the connection, active,
--      product r1, r1 switched on for it          -> type_unavailable
--   3  an ashby_application_links row exists for
--      this Ashby application (the custom
--      integration owns that candidate)           -> custom_integration_owns
--   4  a starting/active assessment exists for
--      (connection, application, type):
--      - its round already completed, expired or
--        was cancelled (part A has no poller, so
--        the row was never settled): the row is
--        settled HERE (completed, or cancelled
--        with round_expired / round_cancelled)
--        and the start continues as a fresh one;
--      - otherwise, same request digest and
--        younger than 10 min                      -> replay (+ its id)
--      - otherwise                                -> already_assessing
--   5  starts today (IST) >= daily_start_cap      -> daily_cap_reached
--      live assessments (starting/active whose
--      round is invited/in_progress, or that has
--      no round yet) >= max_live_assessments      -> live_cap_reached
--   6  p_r1_enabled false (R1_ENABLED off)        -> r1_unavailable
--      india_location_attested false              -> india_not_attested
--   7  in ONE sub-transaction: insert the candidates row, insert the
--      partner_assessments row (starting), CALL THE EXISTING
--      screening_v2.r1_send_round unchanged, then mark the row active with
--      the round id. If r1_send_round answers anything but `ok`, the
--      sub-transaction is rolled back by raising inside it, so neither the
--      candidate row nor the assessment row exists afterwards, and its code
--      is returned: disabled | paused | capacity_exhausted |
--      role_not_configured | invalid_request | candidate_ineligible |
--      round_active | phone_engagement_active | phone_assessment_pending.
--                                                 -> ok (+ ids, expires_at)
-- Lock order: connection, then (inside r1_send_round) r1_settings, then the
-- budget month. Nothing takes r1_settings and then a connection.
-- The join token's plaintext never reaches the database: the API passes its
-- digest only, and r1_send_round stores it on the round as it always has.

create or replace function screening_v2.partner_start_r1_assessment(
  p_connection_id            uuid,
  p_assessment_type_id       uuid,
  p_external_application_id  text,
  p_external_candidate_id    text,
  p_external_job_id          text,
  p_job_name                 text,
  p_request_digest           text,
  p_candidate_name           text,
  p_candidate_email          text,
  p_link_token_digest        text,
  p_expires_at               timestamptz,
  p_r1_enabled               boolean,
  p_now                      timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_conn       screening_v2.partner_connections%rowtype;
  v_type       screening_v2.partner_assessment_types%rowtype;
  v_live       screening_v2.partner_assessments%rowtype;
  v_day_start  timestamptz;
  v_started    integer;
  v_live_count integer;
  v_live_round text;
  v_candidate  uuid;
  v_assessment uuid := gen_random_uuid();
  v_send       jsonb;
  v_code       text;
  v_round      uuid;
begin
  if p_connection_id is null or p_assessment_type_id is null or p_now is null
     or p_external_application_id is null or length(p_external_application_id) not between 1 and 256
     or p_external_candidate_id is null or length(p_external_candidate_id) not between 1 and 256
     or p_external_job_id is null or length(p_external_job_id) not between 1 and 256
     or (p_job_name is not null and length(p_job_name) > 200)
     or p_request_digest is null or p_request_digest !~ '^[a-f0-9]{64}$'
     or p_link_token_digest is null or p_link_token_digest !~ '^[a-f0-9]{64}$'
     or p_candidate_name is null or length(btrim(p_candidate_name)) not between 1 and 201
     or p_candidate_email is null or length(p_candidate_email) not between 3 and 254
     or position('@' in p_candidate_email) = 0
     or p_expires_at is null or p_r1_enabled is null then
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

  -- 3
  if exists (select 1 from screening_v2.ashby_application_links l
              where l.provider = 'ashby' and l.external_application_id = p_external_application_id) then
    return jsonb_build_object('status', 'custom_integration_owns');
  end if;

  -- 4
  select * into v_live from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.external_application_id = p_external_application_id
     and a.assessment_type_id = p_assessment_type_id
     and a.state in ('starting', 'active');
  if found then
    v_live_round := null;
    if v_live.interview_round_id is not null then
      select r.status into v_live_round from screening_v2.interview_rounds r where r.id = v_live.interview_round_id;
    end if;
    if v_live_round in ('completed', 'expired', 'cancelled') then
      -- The round finished without a poller to say so: settle the row and start afresh.
      update screening_v2.partner_assessments
         set state = case when v_live_round = 'completed' then 'completed' else 'cancelled' end,
             cancel_code = case v_live_round when 'completed' then null
                                             when 'expired' then 'round_expired'
                                             else 'round_cancelled' end,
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
  select count(*) into v_live_count
    from screening_v2.partner_assessments a
    left join screening_v2.interview_rounds r on r.id = a.interview_round_id
   where a.connection_id = p_connection_id
     and a.state in ('starting', 'active')
     and (a.interview_round_id is null or r.status in ('invited', 'in_progress'));
  if v_live_count >= v_conn.max_live_assessments then
    return jsonb_build_object('status', 'live_cap_reached');
  end if;

  -- 6
  if not p_r1_enabled then
    return jsonb_build_object('status', 'r1_unavailable');
  end if;
  if not v_conn.india_location_attested then
    return jsonb_build_object('status', 'india_not_attested');
  end if;

  -- 7
  begin
    insert into screening_v2.candidates (
      role_id, owner_id, resume_id, name, email, phone_raw, phone_e164, phone_valid,
      status, consent_source, consent_at, ats_source, ats_external_id, created_at, updated_at)
    values (
      v_type.role_id, null, null, btrim(p_candidate_name), btrim(p_candidate_email), null, null, false,
      'new', null, null, 'ashby_partner', p_external_candidate_id, p_now, p_now)
    returning id into v_candidate;

    insert into screening_v2.partner_assessments (
      id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id,
      external_job_id, job_name, request_digest, candidate_id, state, created_at, updated_at)
    values (
      v_assessment, p_connection_id, p_assessment_type_id, 'r1', p_external_application_id,
      p_external_candidate_id, p_external_job_id, p_job_name, p_request_digest, v_candidate,
      'starting', p_now, p_now);

    v_send := screening_v2.r1_send_round(
      v_candidate, v_type.role_id, v_conn.service_user_id, p_link_token_digest, 'new', p_expires_at, p_now);
    v_code := coalesce(v_send ->> 'status', 'round_create_failed');
    if v_code <> 'ok' then
      -- Undo the two inserts above (and anything r1_send_round did): this block is a
      -- sub-transaction, and the handler below returns the code.
      raise exception 'partner_start_r1_assessment refused' using errcode = 'HPR01';
    end if;
    v_round := (v_send ->> 'id')::uuid;

    update screening_v2.partner_assessments
       set interview_round_id = v_round, state = 'active', updated_at = p_now
     where id = v_assessment;
  exception
    when sqlstate 'HPR01' then
      return jsonb_build_object('status', v_code);
    when unique_violation then
      -- Defensive: the connection lock and check 4 make this unreachable.
      return jsonb_build_object('status', 'already_assessing');
  end;

  return jsonb_build_object(
    'status', 'ok',
    'assessment_id', v_assessment,
    'candidate_id', v_candidate,
    'interview_round_id', v_round,
    'expires_at', v_send -> 'expires_at');
end;
$$;

comment on function screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz) is
  'Ashby partner API assessment.start for R1: guards 1, 3-7 (with the live cap and the settling of a '
  'finished round''s row) under the connection row lock, then the '
  'candidate row, the partner_assessments row and the EXISTING r1_send_round in one sub-transaction; '
  'any refusal from r1_send_round rolls all of it back and is returned as the status.';

revoke all on function screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)
  to service_role;
