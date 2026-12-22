-- 0233 (structured Lexy bots, release 1, slice S1). Lexy can run a STRUCTURED interview: the TA's
-- own questions, section by section, followed up and rated per topic, instead of the sales mock call
-- role-play. This file adds the data the later slices read and write. It changes no existing
-- function, no existing CHECK and no existing row: it SHIPS DARK. Until a bot is published, attached
-- to a job or chosen at a dashboard send (all switched off in the API), no round is ever tied or
-- pinned, and every existing R1 path (send, Meet and public creation, admission, context, scoring)
-- runs exactly as before.
--
-- Structured rounds stay `interview_rounds.kind = 'sales_r1'` on the one seeded R1 role (design 2.1):
-- the bot lives in four new columns on the round, so every one-round-per-person, capacity, consent,
-- Meet and public booking rule keeps working for both bot types without a rewrite.
--
--   §1  r1_bots                  one row per structured bot: the draft (script, scorecard, spoken
--                                settings), its status (draft | live | archived) and its owner.
--   §2  r1_bot_versions          immutable published copies (script + scorecard + spoken settings),
--                                with trg_r1_bot_versions_immutable; then r1_bots.latest_version_id.
--   §3  interview_rounds         r1_bot_id, r1_bot_version_id, r1_bot_resolved_at, r1_bot_tie_source;
--                                chk_interview_rounds_bot_pin, chk_interview_rounds_bot_tie_source,
--                                chk_interview_rounds_bot_tie; trg_interview_rounds_bot_pin_locked.
--       interview_round_attempts r1_start_returned_at.
--   §4  r1_bot_job_attachments   one interview bot per Ashby job (keyed on the Ashby job id).
--   §5  r1_round_preparations    per-round personalised questions (written by the API's prepare job).
--       r1_structured_runs       the worker's per-session ledger (written by r1_structured_record_run).
--   §6  functions: r1_bot_publish, r1_bot_set_status, r1_bot_archive, r1_bot_attach_job,
--       r1_bot_detach_job, r1_bot_booked_count, r1_send_round_with_bot, r1_structured_bot_for_round,
--       r1_structured_pin_round, r1_structured_return_start, r1_structured_sweep_rounds,
--       r1_structured_tie_rounds, r1_structured_record_run; internal helpers
--       r1_structured_round_job and r1_structured_version_personalises.
--   §90 row level security, privileges, comments, PostgREST reload.
--
-- TIE AND PIN. A round is TIED (r1_bot_id set, r1_bot_tie_source 'send' or 'job') by a dashboard send
-- with a bot, by attaching a bot to the round's job, or by the tie sweep. It is PINNED (version and
-- resolved_at set) just before its first admission, and the pin never changes after that
-- (trg_interview_rounds_bot_pin_locked). Before the pin the four columns change only through the
-- functions of §6: each sets the transaction-local marker screening_v2.r1_bot_tie_change around its
-- own write (the 0147 r1_hold_change pattern, set_config in the body, never a function SET clause).
-- The guard is against accidents, not a privilege boundary: only service_role can write the table.
-- Role-play rounds never get these columns written.
--
-- LOCK ORDER (no cycles): attach takes the bot (share), then the job advisory lock
-- (pg_advisory_xact_lock(hashtext('r1_bot_job'), hashtext(job))), then attachment rows, then round
-- rows; detach and the tie sweep take the job lock, then attachment / round rows, and never a bot.
-- Publish, status and archive lock the bot only. The send locks the bot (share) and then
-- r1_send_round's own settings -> month order. The pin locks ONE round row and nothing else (its
-- attachment read takes no lock, and its foreign key checks take key-share locks only, which no bot
-- writer here conflicts with: they lock the bot FOR NO KEY UPDATE or FOR SHARE).
-- r1_structured_return_start locks the round, then the attempt (the r1_settle_attempt order).
--
-- SAFE FOR THE PHONE BOT. No phone function, phone table or phone row is changed. Three existing
-- tables are locked, each FIRST in the strongest mode this file needs (no lock upgrade), in one fixed
-- order (§3 comes right after the two new bot tables for exactly this), and held until this migration
-- commits, so it can never deadlock with a running admission (which locks interview_rounds, then
-- writes call_sessions and interview_round_attempts):
--   interview_rounds            ACCESS EXCLUSIVE (§3: new nullable columns, foreign keys, CHECKs,
--                               trigger); R1 reads and writes of rounds wait until commit.
--   interview_round_attempts    ACCESS EXCLUSIVE (§3: one new nullable column).
--   call_sessions               SHARE ROW EXCLUSIVE (§5: r1_structured_runs.session_id references it):
--                               writes to call_sessions, phone calls' included, wait until this
--                               migration commits; reads never wait.
-- After §3 the file only creates its own tables, indexes and functions, so the wait is the length of
-- the file (well under a second; no table is rewritten, no index is built on an existing table). The
-- lock timeout below makes a busy table fail this deploy cleanly instead of stalling a live call, and
-- the file merges only outside 09:00 to 21:00 IST (design 2.7).
--
-- Forward-only and re-runnable: `create table if not exists`, `add column if not exists`, constraints
-- dropped `if exists` and added `not valid` then validated (CHECKs); foreign keys declared inline with
-- their `add column if not exists` (never dropped: the TST-15 verifier treats that as destructive);
-- `create or replace` functions; `drop trigger if exists` before `create trigger`; grants restated.
-- Nothing is deleted or rewritten. No custom SET clause on any function (the migration role is not a
-- superuser).
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_bots
-- ---------------------------------------------------------------------------------------------
-- max_minutes allows 10..60 (room for release 2); release 1 runs 10..30 only, which the API, the
-- builder, r1_bot_publish and the worker enforce. There is no company-name field: the company is named
-- in Lexy's own hello and the TA's introduction text.
create table if not exists screening_v2.r1_bots (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  bot_type text not null default 'structured',
  status text not null default 'draft',
  owner_id uuid not null,
  max_minutes integer not null default 30,
  role_name text not null default '',
  job_description text not null default '',
  candidate_facts text not null default '',
  draft_script jsonb not null,
  draft_scorecard jsonb not null,
  draft_revision integer not null default 1,
  draft_valid boolean not null default false,
  created_by uuid null,
  updated_by uuid null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz null,
  archived_by uuid null,
  constraint chk_r1_bots_name check (char_length(btrim(name)) between 1 and 80),
  constraint chk_r1_bots_bot_type check (bot_type in ('structured')),
  constraint chk_r1_bots_status check (status in ('draft', 'live', 'archived')),
  constraint chk_r1_bots_max_minutes check (max_minutes between 10 and 60),
  constraint chk_r1_bots_role_name check (char_length(role_name) <= 120),
  constraint chk_r1_bots_job_description check (char_length(job_description) <= 6000),
  constraint chk_r1_bots_candidate_facts check (char_length(candidate_facts) <= 2000),
  constraint chk_r1_bots_draft_script check (
    jsonb_typeof(draft_script) = 'object' and octet_length(draft_script::text) <= 262144),
  constraint chk_r1_bots_draft_scorecard check (
    jsonb_typeof(draft_scorecard) = 'object' and octet_length(draft_scorecard::text) <= 32768),
  constraint chk_r1_bots_draft_revision check (draft_revision >= 1),
  constraint chk_r1_bots_archived check ((status = 'archived') = (archived_at is not null))
);

create unique index if not exists uq_r1_bots_live_name
  on screening_v2.r1_bots (lower(btrim(name)))
  where archived_at is null;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_bot_versions (immutable)
-- ---------------------------------------------------------------------------------------------
-- content_sha = SHA-256 of the canonical JSON (sorted keys, no spaces, UTF-8) of {script, scorecard,
-- spoken}; scorecard_sha of {scorecard} alone. Both are computed by the API
-- (lib/r1/structured/canonical.ts); the database checks their format only. The (bot_id, content_sha)
-- index is deliberately NOT unique: "Copy into draft" of an old version and publish makes a new
-- version number with that old sha (design M7).
create table if not exists screening_v2.r1_bot_versions (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null,
  version integer not null,
  schema_version integer not null default 1,
  script jsonb not null,
  scorecard jsonb not null,
  spoken jsonb not null,
  content_sha text not null,
  scorecard_sha text not null,
  created_by uuid null,
  created_at timestamptz not null default now(),
  constraint fk_r1_bot_versions_bot foreign key (bot_id)
    references screening_v2.r1_bots(id) on delete restrict,
  constraint uq_r1_bot_versions_bot_version unique (bot_id, version),
  constraint chk_r1_bot_versions_version check (version >= 1),
  constraint chk_r1_bot_versions_schema_version check (schema_version in (1)),
  constraint chk_r1_bot_versions_script check (
    jsonb_typeof(script) = 'object' and octet_length(script::text) <= 262144),
  constraint chk_r1_bot_versions_scorecard check (
    jsonb_typeof(scorecard) = 'object' and octet_length(scorecard::text) <= 32768),
  constraint chk_r1_bot_versions_spoken check (
    jsonb_typeof(spoken) = 'object'
    and spoken ?& array['max_minutes', 'role_name', 'job_description', 'candidate_facts']
    and jsonb_typeof(spoken->'max_minutes') = 'number'
    and jsonb_typeof(spoken->'role_name') = 'string'
    and jsonb_typeof(spoken->'job_description') = 'string'
    and jsonb_typeof(spoken->'candidate_facts') = 'string'
    and octet_length(spoken::text) <= 65536),
  constraint chk_r1_bot_versions_content_sha check (content_sha ~ '^[a-f0-9]{64}$'),
  constraint chk_r1_bot_versions_scorecard_sha check (scorecard_sha ~ '^[a-f0-9]{64}$')
);

create index if not exists idx_r1_bot_versions_bot_content_sha
  on screening_v2.r1_bot_versions (bot_id, content_sha);

-- The 0115 consent-template pattern: a version is never changed or removed, so a pinned round's
-- script and scorecard are exactly what the candidate got.
create or replace function screening_v2.prevent_r1_bot_version_mutation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
begin
  raise exception 'r1_bot_versions are immutable: % is not permitted', tg_op
    using errcode = 'P0001';
end;
$$;

drop trigger if exists trg_r1_bot_versions_immutable on screening_v2.r1_bot_versions;
create trigger trg_r1_bot_versions_immutable
  before update or delete on screening_v2.r1_bot_versions
  for each row execute function screening_v2.prevent_r1_bot_version_mutation();

-- r1_bots.latest_version_id now that the versions table exists. The foreign key is declared inline
-- with the column, so `add column if not exists` makes it re-runnable without ever dropping a foreign
-- key (which the TST-15 verifier treats as destructive) and without a DO block. A live bot always has
-- a published version.
alter table screening_v2.r1_bots
  add column if not exists latest_version_id uuid null
    constraint fk_r1_bots_latest_version references screening_v2.r1_bot_versions(id) on delete restrict;

alter table screening_v2.r1_bots
  drop constraint if exists chk_r1_bots_live_has_version;
alter table screening_v2.r1_bots
  add constraint chk_r1_bots_live_has_version check (status <> 'live' or latest_version_id is not null) not valid;
alter table screening_v2.r1_bots
  validate constraint chk_r1_bots_live_has_version;

-- ---------------------------------------------------------------------------------------------
-- §3. interview_rounds and interview_round_attempts columns (the first locks on existing tables)
-- ---------------------------------------------------------------------------------------------
-- New nullable columns without defaults: a catalogue change only, no rewrite. Every existing round
-- is a role-play round and keeps all four null.
-- The two foreign keys are declared inline with their columns (re-runnable through `if not exists`, no
-- foreign key is ever dropped); checking them reads only the new all-null columns.
alter table screening_v2.interview_rounds
  add column if not exists r1_bot_id uuid null
    constraint fk_interview_rounds_r1_bot references screening_v2.r1_bots(id) on delete restrict,
  add column if not exists r1_bot_version_id uuid null
    constraint fk_interview_rounds_r1_bot_version references screening_v2.r1_bot_versions(id) on delete restrict,
  add column if not exists r1_bot_resolved_at timestamptz null,
  add column if not exists r1_bot_tie_source text null;

-- The pin: a version only with a resolution time, and only on a round that names its bot.
alter table screening_v2.interview_rounds
  drop constraint if exists chk_interview_rounds_bot_pin;
alter table screening_v2.interview_rounds
  add constraint chk_interview_rounds_bot_pin check (
    (r1_bot_resolved_at is null) = (r1_bot_version_id is null)
    and (r1_bot_version_id is null or r1_bot_id is not null)
  ) not valid;
alter table screening_v2.interview_rounds
  validate constraint chk_interview_rounds_bot_pin;

alter table screening_v2.interview_rounds
  drop constraint if exists chk_interview_rounds_bot_tie_source;
alter table screening_v2.interview_rounds
  add constraint chk_interview_rounds_bot_tie_source check (
    r1_bot_tie_source is null or r1_bot_tie_source in ('send', 'job')
  ) not valid;
alter table screening_v2.interview_rounds
  validate constraint chk_interview_rounds_bot_tie_source;

-- A tie names its bot, and an unpinned round with a bot says who tied it. (A round pinned through
-- its job's attachment without an earlier tie has a bot and a pin but no tie source.)
alter table screening_v2.interview_rounds
  drop constraint if exists chk_interview_rounds_bot_tie;
alter table screening_v2.interview_rounds
  add constraint chk_interview_rounds_bot_tie check (
    (r1_bot_tie_source is null or r1_bot_id is not null)
    and (r1_bot_id is null or r1_bot_resolved_at is not null or r1_bot_tie_source is not null)
  ) not valid;
alter table screening_v2.interview_rounds
  validate constraint chk_interview_rounds_bot_tie;

create index if not exists idx_interview_rounds_r1_bot
  on screening_v2.interview_rounds (r1_bot_id)
  where r1_bot_id is not null;

-- Once pinned, the four columns never change. Before the pin, only the §6 functions change them:
-- each sets the transaction-local marker around its own write. A no-op write (same values) is never
-- refused. SECURITY INVOKER: it reads only the row and a setting.
create or replace function screening_v2.reject_interview_round_bot_pin_change()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.r1_bot_id is not distinct from old.r1_bot_id
     and new.r1_bot_version_id is not distinct from old.r1_bot_version_id
     and new.r1_bot_resolved_at is not distinct from old.r1_bot_resolved_at
     and new.r1_bot_tie_source is not distinct from old.r1_bot_tie_source then
    return new;
  end if;
  if old.r1_bot_resolved_at is not null then
    raise exception 'interview_rounds bot pin of round % never changes once it is pinned', old.id
      using errcode = 'P0001';
  end if;
  if coalesce(current_setting('screening_v2.r1_bot_tie_change', true), '') <> 'on' then
    raise exception 'interview_rounds bot tie of round % changes only through the screening_v2 r1 bot functions', old.id
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- drop + create: in this transaction interview_rounds is already held ACCESS EXCLUSIVE by the column
-- additions above, so the drop adds no lock of its own.
drop trigger if exists trg_interview_rounds_bot_pin_locked on screening_v2.interview_rounds;
create trigger trg_interview_rounds_bot_pin_locked
  before update of r1_bot_id, r1_bot_version_id, r1_bot_resolved_at, r1_bot_tie_source
  on screening_v2.interview_rounds
  for each row execute function screening_v2.reject_interview_round_bot_pin_change();

-- Set once when the API gives a start back because the worker could not run a structured interview.
alter table screening_v2.interview_round_attempts
  add column if not exists r1_start_returned_at timestamptz null;

-- ---------------------------------------------------------------------------------------------
-- §4. r1_bot_job_attachments
-- ---------------------------------------------------------------------------------------------
-- Keyed on the Ashby job id, not on ashby_job_mappings.id: mappings are archived and re-added
-- (0109, 0152 §3), and uq_ashby_job_mappings_live_job allows one live mapping per job of either kind.
-- No change to ashby_job_mappings. A detached row stays as history.
create table if not exists screening_v2.r1_bot_job_attachments (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null,
  provider text not null default 'ashby',
  external_job_id text not null,
  job_label text not null default '',
  attached_by uuid not null,
  attached_at timestamptz not null default now(),
  detached_at timestamptz null,
  detached_by uuid null,
  constraint fk_r1_bot_job_attachments_bot foreign key (bot_id)
    references screening_v2.r1_bots(id) on delete restrict,
  constraint chk_r1_bot_job_attachments_provider check (provider = 'ashby'),
  constraint chk_r1_bot_job_attachments_job check (char_length(external_job_id) between 1 and 256),
  constraint chk_r1_bot_job_attachments_label check (char_length(job_label) <= 120),
  constraint chk_r1_bot_job_attachments_detached check ((detached_at is null) = (detached_by is null))
);

create unique index if not exists uq_r1_bot_job_attachments_live_job
  on screening_v2.r1_bot_job_attachments (provider, external_job_id)
  where detached_at is null;
create index if not exists idx_r1_bot_job_attachments_live_bot
  on screening_v2.r1_bot_job_attachments (bot_id)
  where detached_at is null;

-- ---------------------------------------------------------------------------------------------
-- §5. r1_round_preparations and r1_structured_runs
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_round_preparations (
  id uuid primary key default gen_random_uuid(),
  round_id uuid not null,
  bot_version_id uuid not null,
  status text not null,
  questions jsonb not null default '[]'::jsonb,
  topic_failures jsonb not null default '[]'::jsonb,
  reason text null,
  model text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fk_r1_round_preparations_round foreign key (round_id)
    references screening_v2.interview_rounds(id) on delete cascade,
  constraint fk_r1_round_preparations_version foreign key (bot_version_id)
    references screening_v2.r1_bot_versions(id) on delete restrict,
  constraint uq_r1_round_preparations_round_version unique (round_id, bot_version_id),
  constraint chk_r1_round_preparations_status check (
    status in ('ready', 'partial', 'failed', 'no_resume', 'nothing_to_do')),
  constraint chk_r1_round_preparations_questions check (
    jsonb_typeof(questions) = 'array' and octet_length(questions::text) <= 32768),
  constraint chk_r1_round_preparations_topic_failures check (
    jsonb_typeof(topic_failures) = 'array' and octet_length(topic_failures::text) <= 32768),
  constraint chk_r1_round_preparations_reason check (reason is null or reason ~ '^[a-z0-9_]{1,64}$'),
  constraint chk_r1_round_preparations_model check (model is null or char_length(model) <= 64)
);

-- The ledger: one row per R1 session, the newest seq wins. 49152 bytes fits the 64 kB internal route
-- with its envelope (design m22).
create table if not exists screening_v2.r1_structured_runs (
  session_id uuid primary key,
  round_id uuid not null,
  bot_version_id uuid not null,
  seq integer not null,
  final boolean not null default false,
  ledger jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fk_r1_structured_runs_session foreign key (session_id)
    references screening_v2.call_sessions(id) on delete cascade,
  constraint fk_r1_structured_runs_round foreign key (round_id)
    references screening_v2.interview_rounds(id) on delete cascade,
  constraint fk_r1_structured_runs_version foreign key (bot_version_id)
    references screening_v2.r1_bot_versions(id) on delete restrict,
  constraint chk_r1_structured_runs_seq check (seq >= 1),
  constraint chk_r1_structured_runs_ledger check (
    jsonb_typeof(ledger) = 'object' and octet_length(ledger::text) <= 49152)
);

create index if not exists idx_r1_structured_runs_round
  on screening_v2.r1_structured_runs (round_id);

-- ---------------------------------------------------------------------------------------------
-- §6. Functions
-- ---------------------------------------------------------------------------------------------

-- Internal: the Ashby job of a round = the newest r1_meet_bookings row of the round, its
-- ashby_application_id, that link's OWN external_job_id (not the mapping's, which may be archived).
-- Null when the round has no booking or the newest booking's application has no link.
create or replace function screening_v2.r1_structured_round_job(p_round_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select l.external_job_id
    from (select b.ashby_application_id
            from screening_v2.r1_meet_bookings b
           where b.round_id = p_round_id
           order by b.created_at desc, b.id desc
           limit 1) nb
    left join screening_v2.ashby_application_links l
      on l.provider = 'ashby' and l.external_application_id = nb.ashby_application_id;
$$;

-- Internal: whether a script has a topic marked "Fit it to each candidate's resume".
create or replace function screening_v2.r1_structured_version_personalises(p_script jsonb)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(
    jsonb_path_exists(p_script, '$.intro.topics[*].personalise ? (@ == true)')
    or jsonb_path_exists(p_script, '$.qualifications.topics[*].personalise ? (@ == true)')
    or jsonb_path_exists(p_script, '$.core.sections[*].topics[*].personalise ? (@ == true)')
    or jsonb_path_exists(p_script, '$.wrapup.topics[*].personalise ? (@ == true)'),
    false);
$$;

-- Publish (design 2.5). Locks the bot. Refuses archived, revision_conflict, draft_invalid and, in
-- release 1, max_minutes_over_limit (above 30, on the bot or in p_spoken). The stored `spoken` is BUILT
-- from the bot's own columns {max_minutes, role_name, job_description, candidate_facts}; p_spoken may
-- be null, and when given it must equal that object exactly (else spoken_mismatch), so the API's
-- content_sha covers what is stored. max_minutes is an integer, 10 to 30 in release 1.
-- When p_content_sha equals the LATEST version's sha no
-- version is made (an identical publish); otherwise version = max + 1 with the draft's script and
-- scorecard, even when the sha equals an older version's (M7). Sets latest_version_id; Live when
-- p_go_live. Audited (resource_update, {resource:'r1_bot', event:'publish'}).
create or replace function screening_v2.r1_bot_publish(
  p_bot_id uuid,
  p_expected_revision integer,
  p_content_sha text,
  p_scorecard_sha text,
  p_spoken jsonb,
  p_go_live boolean,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_bot screening_v2.r1_bots%rowtype;
  v_latest screening_v2.r1_bot_versions%rowtype;
  v_version integer;
  v_version_id uuid;
  v_created boolean := false;
  v_status text;
  v_spoken jsonb;
begin
  if p_actor is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_bot_id is null or p_expected_revision is null
     or p_content_sha is null or p_content_sha !~ '^[a-f0-9]{64}$'
     or p_scorecard_sha is null or p_scorecard_sha !~ '^[a-f0-9]{64}$'
     or (p_spoken is not null and (
           jsonb_typeof(p_spoken) <> 'object'
           or jsonb_typeof(p_spoken->'max_minutes') is distinct from 'number'
           or (p_spoken->>'max_minutes') !~ '^[0-9]{1,4}$')) then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_bot from screening_v2.r1_bots where id = p_bot_id for no key update;
  if not found then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  if v_bot.status = 'archived' then
    return jsonb_build_object('status', 'archived');
  end if;
  if v_bot.draft_revision <> p_expected_revision then
    return jsonb_build_object('status', 'revision_conflict', 'revision', v_bot.draft_revision);
  end if;
  if not v_bot.draft_valid then
    return jsonb_build_object('status', 'draft_invalid');
  end if;
  -- Release 1: an integer from 10 to 30 minutes, on the bot and in what the API hashed.
  if v_bot.max_minutes > 30 or coalesce((p_spoken->>'max_minutes')::integer, 0) > 30 then
    return jsonb_build_object('status', 'max_minutes_over_limit');
  end if;
  if v_bot.max_minutes < 10 or coalesce((p_spoken->>'max_minutes')::integer, 10) < 10 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_spoken := jsonb_build_object('max_minutes', v_bot.max_minutes, 'role_name', v_bot.role_name,
                                 'job_description', v_bot.job_description,
                                 'candidate_facts', v_bot.candidate_facts);
  if p_spoken is not null and p_spoken <> v_spoken then
    return jsonb_build_object('status', 'spoken_mismatch');
  end if;

  if v_bot.latest_version_id is not null then
    select * into v_latest from screening_v2.r1_bot_versions where id = v_bot.latest_version_id;
  end if;

  if v_latest.id is not null and v_latest.content_sha = p_content_sha then
    v_version := v_latest.version;
    v_version_id := v_latest.id;
  else
    select coalesce(max(v.version), 0) + 1 into v_version
      from screening_v2.r1_bot_versions v where v.bot_id = v_bot.id;
    insert into screening_v2.r1_bot_versions
      (bot_id, version, schema_version, script, scorecard, spoken, content_sha, scorecard_sha, created_by)
    values
      (v_bot.id, v_version, 1, v_bot.draft_script, v_bot.draft_scorecard, v_spoken,
       p_content_sha, p_scorecard_sha, p_actor)
    returning id into v_version_id;
    v_created := true;
  end if;

  v_status := case when coalesce(p_go_live, false) then 'live' else v_bot.status end;
  if v_created or v_status is distinct from v_bot.status then
    update screening_v2.r1_bots
       set latest_version_id = v_version_id,
           status = v_status,
           updated_by = p_actor,
           updated_at = now()
     where id = v_bot.id;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_bot.id::text, 'success',
     jsonb_build_object('resource', 'r1_bot', 'event', 'publish', 'version', v_version,
                        'version_id', v_version_id, 'created', v_created,
                        'go_live', coalesce(p_go_live, false), 'status', v_status));

  return jsonb_build_object('status', 'ok', 'version', v_version, 'version_id', v_version_id,
                            'created', v_created, 'bot_status', v_status);
end;
$$;

-- Take a live bot offline (back to draft). Only 'draft' is accepted: a bot goes live through
-- r1_bot_publish. Refused while the bot is attached to a job. Rounds already tied or pinned to it keep
-- running on it (design m13).
create or replace function screening_v2.r1_bot_set_status(
  p_bot_id uuid,
  p_status text,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_bot screening_v2.r1_bots%rowtype;
begin
  if p_actor is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_status is null or p_status <> 'draft' then
    return jsonb_build_object('status', 'invalid_status');
  end if;
  select * into v_bot from screening_v2.r1_bots where id = p_bot_id for no key update;
  if not found then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  if v_bot.status = 'archived' then
    return jsonb_build_object('status', 'bot_archived');
  end if;
  if exists (select 1 from screening_v2.r1_bot_job_attachments a
              where a.bot_id = v_bot.id and a.detached_at is null) then
    return jsonb_build_object('status', 'attached_to_jobs');
  end if;
  if v_bot.status = 'draft' then
    return jsonb_build_object('status', 'ok', 'changed', false, 'bot_status', 'draft');
  end if;
  update screening_v2.r1_bots
     set status = 'draft', updated_by = p_actor, updated_at = now()
   where id = v_bot.id;
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_bot.id::text, 'success',
     jsonb_build_object('resource', 'r1_bot', 'event', 'status', 'from', v_bot.status, 'to', 'draft'));
  return jsonb_build_object('status', 'ok', 'changed', true, 'bot_status', 'draft');
end;
$$;

-- Archive. Refused while attached. Idempotent. Frees the name (the unique name index covers live
-- and draft bots only). Rounds already tied or pinned to it keep running on it.
create or replace function screening_v2.r1_bot_archive(
  p_bot_id uuid,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_bot screening_v2.r1_bots%rowtype;
begin
  if p_actor is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  select * into v_bot from screening_v2.r1_bots where id = p_bot_id for no key update;
  if not found then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  if v_bot.status = 'archived' then
    return jsonb_build_object('status', 'ok', 'already_archived', true);
  end if;
  if exists (select 1 from screening_v2.r1_bot_job_attachments a
              where a.bot_id = v_bot.id and a.detached_at is null) then
    return jsonb_build_object('status', 'attached_to_jobs');
  end if;
  update screening_v2.r1_bots
     set status = 'archived', archived_at = now(), archived_by = p_actor,
         updated_by = p_actor, updated_at = now()
   where id = v_bot.id;
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_bot.id::text, 'success',
     jsonb_build_object('resource', 'r1_bot', 'event', 'archive', 'from', v_bot.status));
  return jsonb_build_object('status', 'ok', 'already_archived', false);
end;
$$;

-- Attach a live bot to an Ashby job (design 2.6). The API checks the switch and the public slot rule
-- before calling. Refuses bot_not_found, bot_archived, bot_not_live; no_live_mapping unless a
-- non-archived mapping of the job exists (either kind). Under the job's advisory lock: the same bot
-- answers `unchanged`; another bot answers `job_has_bot` unless p_replace, which detaches it. Then
-- ties every live, unpinned, unstarted round whose newest booking's application belongs to the job
-- (r1_bot_tie_source 'job') that is untied or, with replace, tied by the job to the replaced bot. A
-- round a detach-with-keep left on its bot stays there; a dashboard-send tie is never touched.
create or replace function screening_v2.r1_bot_attach_job(
  p_bot_id uuid,
  p_external_job_id text,
  p_job_label text,
  p_replace boolean default false,
  p_actor uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_bot screening_v2.r1_bots%rowtype;
  v_current screening_v2.r1_bot_job_attachments%rowtype;
  v_other_name text;
  v_replaced uuid;
  v_attachment uuid;
  v_tied integer := 0;
begin
  if p_actor is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_bot_id is null or p_external_job_id is null
     or char_length(p_external_job_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  -- The refusals first (design 2.6 order), then the job's advisory lock. Lock order here: bot (share),
  -- job, attachments, rounds. No path takes the job lock and then a bot lock, so this cannot cycle.
  select * into v_bot from screening_v2.r1_bots where id = p_bot_id for share;
  if not found then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  if v_bot.status = 'archived' then
    return jsonb_build_object('status', 'bot_archived');
  end if;
  if v_bot.status <> 'live' then
    return jsonb_build_object('status', 'bot_not_live');
  end if;
  if not exists (
    select 1 from screening_v2.ashby_job_mappings m
     where m.provider = 'ashby' and m.external_job_id = p_external_job_id and m.archived_at is null
  ) then
    return jsonb_build_object('status', 'no_live_mapping');
  end if;

  perform pg_advisory_xact_lock(hashtext('r1_bot_job'), hashtext(p_external_job_id));

  select * into v_current
    from screening_v2.r1_bot_job_attachments a
   where a.provider = 'ashby' and a.external_job_id = p_external_job_id and a.detached_at is null
   for update;
  if found then
    if v_current.bot_id = v_bot.id then
      return jsonb_build_object('status', 'unchanged', 'attachment_id', v_current.id, 'bot_id', v_bot.id);
    end if;
    if not coalesce(p_replace, false) then
      select b.name into v_other_name from screening_v2.r1_bots b where b.id = v_current.bot_id;
      return jsonb_build_object('status', 'job_has_bot', 'bot_id', v_current.bot_id, 'bot_name', v_other_name);
    end if;
    update screening_v2.r1_bot_job_attachments
       set detached_at = now(), detached_by = p_actor
     where id = v_current.id;
    v_replaced := v_current.bot_id;
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_current.bot_id::text, 'success',
       jsonb_build_object('resource', 'r1_bot_job', 'event', 'detach', 'external_job_id', p_external_job_id,
                          'replaced_by_bot_id', v_bot.id));
  end if;

  insert into screening_v2.r1_bot_job_attachments (bot_id, provider, external_job_id, job_label, attached_by)
  values (v_bot.id, 'ashby', p_external_job_id, left(coalesce(btrim(p_job_label), ''), 120), p_actor)
  returning id into v_attachment;

  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'on', true);
  update screening_v2.interview_rounds r
     set r1_bot_id = v_bot.id, r1_bot_tie_source = 'job'
   where r.r1_bot_resolved_at is null
     and r.starts_used = 0
     and r.status in ('invited', 'in_progress')
     and r.expires_at > now()
     -- Untied rounds, and (replace) the replaced bot's job ties. A round a detach-with-keep left on
     -- its bot stays there; a send tie is never touched.
     and (r.r1_bot_id is null
          or (v_replaced is not null and r.r1_bot_id = v_replaced and r.r1_bot_tie_source = 'job'))
     and screening_v2.r1_structured_round_job(r.id) = p_external_job_id;
  get diagnostics v_tied = row_count;
  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'off', true);

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_bot.id::text, 'success',
     jsonb_build_object('resource', 'r1_bot_job', 'event', 'attach', 'external_job_id', p_external_job_id,
                        'replaced_bot_id', v_replaced, 'tied', v_tied));

  return jsonb_build_object('status', 'ok', 'attachment_id', v_attachment, 'bot_id', v_bot.id,
                            'replaced_bot_id', v_replaced, 'tied', v_tied);
end;
$$;

-- Detach the job's bot. With p_keep_booked (default) every tie stays (those interviews run on the
-- bot they were tied to). Without it, the job's rounds tied by a job attachment that are not pinned
-- are untied, so they get the mock call; a dashboard-send tie and a pin are never touched. With
-- p_expected_bot_id, the detach happens only when that bot is the job's live attachment (bot_mismatch
-- otherwise, nothing changed), so a dialog opened for one bot never detaches another.
create or replace function screening_v2.r1_bot_detach_job(
  p_external_job_id text,
  p_keep_booked boolean default true,
  p_actor uuid default null,
  p_expected_bot_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_current screening_v2.r1_bot_job_attachments%rowtype;
  v_keep boolean := coalesce(p_keep_booked, true);
  v_kept integer := 0;
  v_untied integer := 0;
begin
  if p_actor is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_external_job_id is null or char_length(p_external_job_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  perform pg_advisory_xact_lock(hashtext('r1_bot_job'), hashtext(p_external_job_id));

  select * into v_current
    from screening_v2.r1_bot_job_attachments a
   where a.provider = 'ashby' and a.external_job_id = p_external_job_id and a.detached_at is null
   for update;
  if not found then
    return jsonb_build_object('status', 'not_attached', 'detached', false, 'kept', 0, 'untied', 0);
  end if;
  if p_expected_bot_id is not null and v_current.bot_id <> p_expected_bot_id then
    return jsonb_build_object('status', 'bot_mismatch', 'bot_id', v_current.bot_id,
                              'detached', false, 'kept', 0, 'untied', 0);
  end if;

  update screening_v2.r1_bot_job_attachments
     set detached_at = now(), detached_by = p_actor
   where id = v_current.id;

  if v_keep then
    select count(*)::integer into v_kept
      from screening_v2.interview_rounds r
     where r.r1_bot_tie_source = 'job'
       and r.r1_bot_resolved_at is null
       and r.status in ('invited', 'in_progress')
       and r.expires_at > now()
       and screening_v2.r1_structured_round_job(r.id) = p_external_job_id;
  else
    perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'on', true);
    update screening_v2.interview_rounds r
       set r1_bot_id = null, r1_bot_tie_source = null
     where r.r1_bot_tie_source = 'job'
       and r.r1_bot_resolved_at is null
       and screening_v2.r1_structured_round_job(r.id) = p_external_job_id;
    get diagnostics v_untied = row_count;
    perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'off', true);
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor, 'recruiter', 'resource_update', 'r1_bot', v_current.bot_id::text, 'success',
     jsonb_build_object('resource', 'r1_bot_job', 'event', 'detach', 'external_job_id', p_external_job_id,
                        'keep_booked', v_keep, 'kept', v_kept, 'untied', v_untied));

  return jsonb_build_object('status', 'ok', 'detached', true, 'bot_id', v_current.bot_id,
                            'kept', v_kept, 'untied', v_untied);
end;
$$;

-- Read only, for the detach dialog: live, unpinned rounds of the job that are tied. `booked` counts
-- them all; `job_tied` are the ones the detach choice applies to; `send_tied` keep their bot anyway.
create or replace function screening_v2.r1_bot_booked_count(p_external_job_id text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'status', 'ok',
    'booked', count(*)::integer,
    'job_tied', (count(*) filter (where r.r1_bot_tie_source = 'job'))::integer,
    'send_tied', (count(*) filter (where r.r1_bot_tie_source = 'send'))::integer)
    from screening_v2.interview_rounds r
   where r.r1_bot_id is not null
     and r.r1_bot_resolved_at is null
     and r.status in ('invited', 'in_progress')
     and r.expires_at > now()
     and screening_v2.r1_structured_round_job(r.id) = p_external_job_id;
$$;

-- A dashboard send with a structured bot: refuses a missing, archived or not-live bot, then calls the
-- UNCHANGED r1_send_round (0147) and, on ok, ties the new round to the bot (source 'send'). One
-- transaction: a round never exists without its chosen bot. Answers r1_send_round's object plus bot_id
-- on ok, or bot_not_found | bot_archived | bot_not_live.
create or replace function screening_v2.r1_send_round_with_bot(
  p_candidate_id uuid,
  p_role_id uuid,
  p_created_by uuid,
  p_link_token_digest text,
  p_candidate_status_at_send text,
  p_expires_at timestamptz,
  p_bot_id uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_bot screening_v2.r1_bots%rowtype;
  v_result jsonb;
begin
  if p_bot_id is null then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  -- Lock order: the bot (share: it can't be taken offline or archived under the send), then
  -- r1_send_round's settings -> month.
  select * into v_bot from screening_v2.r1_bots where id = p_bot_id for share;
  if not found then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  if v_bot.status = 'archived' then
    return jsonb_build_object('status', 'bot_archived');
  end if;
  if v_bot.status <> 'live' then
    return jsonb_build_object('status', 'bot_not_live');
  end if;

  v_result := screening_v2.r1_send_round(p_candidate_id, p_role_id, p_created_by, p_link_token_digest,
                                         p_candidate_status_at_send, p_expires_at, p_now);
  if v_result->>'status' is distinct from 'ok' then
    return v_result;
  end if;

  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'on', true);
  update screening_v2.interview_rounds
     set r1_bot_id = v_bot.id, r1_bot_tie_source = 'send'
   where id = (v_result->>'id')::uuid;
  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'off', true);

  return v_result || jsonb_build_object('bot_id', v_bot.id);
end;
$$;

-- Read only, takes no lock: which bot a round would run on. The pinned bot and version; else the tied
-- bot (r1_bot_id) with its latest version; else the bot attached (live attachment) to the job of the
-- round's newest booking, found through that booking's application link's own external_job_id. Null
-- (SQL null) for a round with no tie and no attached job. Answers {bot_id, version_id}.
create or replace function screening_v2.r1_structured_bot_for_round(p_round_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object('bot_id', b.id,
                            'version_id', coalesce(r.r1_bot_version_id, b.latest_version_id))
    from screening_v2.interview_rounds r
    join screening_v2.r1_bots b
      on b.id = coalesce(
           r.r1_bot_id,
           (select a.bot_id
              from screening_v2.r1_bot_job_attachments a
             where a.provider = 'ashby'
               and a.detached_at is null
               and a.external_job_id = screening_v2.r1_structured_round_job(r.id)))
   where r.id = p_round_id;
$$;

-- The pin, just before a round's first admission (design 3.4). Locks the round row only. Refuses
-- unless the round is unpinned, unstarted (starts_used = 0), live and not expired; a tied round is
-- pinned to its own tie only, and an untied round only to the bot of its job's live attachment
-- (r1_structured_round_job; read, not locked); and the bot has a published version of its own. Idempotent: the same bot answers the
-- existing pin. Writes r1_bot_id, r1_bot_version_id (the bot's latest version) and r1_bot_resolved_at.
create or replace function screening_v2.r1_structured_pin_round(
  p_round_id uuid,
  p_bot_id uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_round screening_v2.interview_rounds%rowtype;
  v_version uuid;
  v_bot_found boolean;
  v_attached uuid;
begin
  if p_round_id is null or p_bot_id is null or p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_round from screening_v2.interview_rounds where id = p_round_id for update;
  if not found then
    return jsonb_build_object('status', 'round_not_found');
  end if;
  if v_round.r1_bot_resolved_at is not null then
    if v_round.r1_bot_id = p_bot_id then
      return jsonb_build_object('status', 'ok', 'already', true, 'bot_id', v_round.r1_bot_id,
                                'version_id', v_round.r1_bot_version_id,
                                'resolved_at', v_round.r1_bot_resolved_at);
    end if;
    return jsonb_build_object('status', 'already_pinned', 'bot_id', v_round.r1_bot_id,
                              'version_id', v_round.r1_bot_version_id);
  end if;
  if v_round.starts_used > 0 then
    return jsonb_build_object('status', 'round_started');
  end if;
  if v_round.status not in ('invited', 'in_progress') then
    return jsonb_build_object('status', 'round_not_live');
  end if;
  if v_round.expires_at <= p_now then
    return jsonb_build_object('status', 'round_expired');
  end if;
  if v_round.r1_bot_id is not null and v_round.r1_bot_id <> p_bot_id then
    return jsonb_build_object('status', 'bot_mismatch', 'bot_id', v_round.r1_bot_id);
  end if;
  if v_round.r1_bot_id is null then
    -- Untied: only the bot attached to the round's job right now (review F3). A plain read: the
    -- round row stays the only row this function locks.
    select a.bot_id into v_attached
      from screening_v2.r1_bot_job_attachments a
     where a.provider = 'ashby'
       and a.detached_at is null
       and a.external_job_id = screening_v2.r1_structured_round_job(v_round.id);
    if v_attached is distinct from p_bot_id then
      return jsonb_build_object('status', 'bot_mismatch', 'bot_id', v_attached);
    end if;
  end if;

  -- No lock on the bot: an offline or archived bot still finishes its tied rounds (ruling Q16).
  select true, v.id into v_bot_found, v_version
    from screening_v2.r1_bots b
    left join screening_v2.r1_bot_versions v on v.id = b.latest_version_id and v.bot_id = b.id
   where b.id = p_bot_id;
  if v_bot_found is null then
    return jsonb_build_object('status', 'bot_not_found');
  end if;
  -- No published version, or a latest version that is not this bot's own.
  if v_version is null then
    return jsonb_build_object('status', 'bot_has_no_version');
  end if;

  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'on', true);
  update screening_v2.interview_rounds
     set r1_bot_id = p_bot_id, r1_bot_version_id = v_version, r1_bot_resolved_at = p_now
   where id = v_round.id;
  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'off', true);

  return jsonb_build_object('status', 'ok', 'already', false, 'bot_id', p_bot_id,
                            'version_id', v_version, 'resolved_at', p_now);
end;
$$;

-- Give a start back (design 3.4): the worker could not run the pinned structured interview (an older
-- worker without the capability). Locks the round, then the attempt (the r1_settle_attempt order).
-- Only when the attempt's round is pinned structured, the attempt is not counted, it has no candidate
-- turn and has not been given back already: starts_used - 1 and r1_start_returned_at stamped.
-- Idempotent: a second call answers returned false. Never touches capacity.
create or replace function screening_v2.r1_structured_return_start(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_round_id uuid;
  v_round screening_v2.interview_rounds%rowtype;
  v_attempt screening_v2.interview_round_attempts%rowtype;
begin
  select a.round_id into v_round_id
    from screening_v2.interview_round_attempts a
   where a.session_id = p_session_id;
  if not found then
    return jsonb_build_object('status', 'attempt_not_found', 'returned', false);
  end if;

  select * into v_round from screening_v2.interview_rounds where id = v_round_id for update;
  select * into v_attempt
    from screening_v2.interview_round_attempts
   where session_id = p_session_id
     for update;

  if v_attempt.r1_start_returned_at is not null then
    return jsonb_build_object('status', 'ok', 'returned', false, 'reason', 'already_returned');
  end if;
  if v_round.r1_bot_version_id is null then
    return jsonb_build_object('status', 'ok', 'returned', false, 'reason', 'not_structured');
  end if;
  if v_attempt.counted then
    return jsonb_build_object('status', 'ok', 'returned', false, 'reason', 'attempt_counted');
  end if;
  if exists (select 1 from screening_v2.transcript_turns t
              where t.session_id = p_session_id and t.speaker = 'candidate') then
    return jsonb_build_object('status', 'ok', 'returned', false, 'reason', 'candidate_spoke');
  end if;
  if v_round.starts_used < 1 then
    return jsonb_build_object('status', 'ok', 'returned', false, 'reason', 'no_start_used');
  end if;

  update screening_v2.interview_round_attempts
     set r1_start_returned_at = now()
   where session_id = p_session_id;
  update screening_v2.interview_rounds
     set starts_used = starts_used - 1
   where id = v_round.id;

  return jsonb_build_object('status', 'ok', 'returned', true);
end;
$$;

-- The sweep's read (design 2.6, m3), set-based, read only. Part 'tie': untied, unpinned, unstarted,
-- live rounds created in the last 14 days whose newest booking's job has a live attachment (bot_id =
-- that bot). Part 'prepare': tied, unpinned, unstarted, live rounds whose bot's latest version has a
-- personalised topic and no r1_round_preparations row for that version. At most p_limit rows per part
-- (1..1000), oldest first.
create or replace function screening_v2.r1_structured_sweep_rounds(p_limit integer)
returns table (part text, round_id uuid, bot_id uuid, bot_version_id uuid)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  (select 'tie'::text, r.id, a.bot_id, b.latest_version_id
     from screening_v2.interview_rounds r
     join screening_v2.r1_bot_job_attachments a
       on a.provider = 'ashby'
      and a.detached_at is null
      and a.external_job_id = screening_v2.r1_structured_round_job(r.id)
     join screening_v2.r1_bots b on b.id = a.bot_id
    where r.r1_bot_id is null
      and r.r1_bot_resolved_at is null
      and r.starts_used = 0
      and r.status in ('invited', 'in_progress')
      and r.expires_at > now()
      and r.created_at > now() - interval '14 days'
    order by r.created_at, r.id
    limit least(greatest(coalesce(p_limit, 200), 1), 1000))
  union all
  (select 'prepare'::text, r.id, r.r1_bot_id, v.id
     from screening_v2.interview_rounds r
     join screening_v2.r1_bots b on b.id = r.r1_bot_id
     join screening_v2.r1_bot_versions v on v.id = b.latest_version_id
    where r.r1_bot_id is not null
      and r.r1_bot_resolved_at is null
      and r.starts_used = 0
      and r.status in ('invited', 'in_progress')
      and r.expires_at > now()
      and screening_v2.r1_structured_version_personalises(v.script)
      and not exists (select 1 from screening_v2.r1_round_preparations p
                       where p.round_id = r.id and p.bot_version_id = v.id)
    order by r.created_at, r.id
    limit least(greatest(coalesce(p_limit, 200), 1), 1000));
$$;

-- Ties the sweep's part 'tie' rounds that are STILL untied, unpinned, unstarted and live, each to the
-- bot attached to its job now (source 'job'). Under each job's advisory lock (sorted), then the round
-- locks in id order, so it never races an attach or a detach of the same job. At most 1000 ids.
-- Answers {status, tied, rounds:[{round_id, bot_id}]}.
create or replace function screening_v2.r1_structured_tie_rounds(p_round_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids uuid[];
  v_job text;
  v_rounds jsonb;
begin
  v_ids := array(select distinct x from unnest(coalesce(p_round_ids, array[]::uuid[])) x
                  where x is not null order by x limit 1000);
  if cardinality(v_ids) = 0 then
    return jsonb_build_object('status', 'ok', 'tied', 0, 'rounds', '[]'::jsonb);
  end if;

  for v_job in
    select distinct j.job
      from (select screening_v2.r1_structured_round_job(x) as job from unnest(v_ids) x) j
     where j.job is not null
     order by j.job
  loop
    perform pg_advisory_xact_lock(hashtext('r1_bot_job'), hashtext(v_job));
  end loop;

  perform 1 from screening_v2.interview_rounds r where r.id = any(v_ids) order by r.id for update;

  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'on', true);
  with tied as (
    update screening_v2.interview_rounds r
       set r1_bot_id = t.bot_id, r1_bot_tie_source = 'job'
      from (select r2.id, a.bot_id
              from screening_v2.interview_rounds r2
              join screening_v2.r1_bot_job_attachments a
                on a.provider = 'ashby'
               and a.detached_at is null
               and a.external_job_id = screening_v2.r1_structured_round_job(r2.id)
             where r2.id = any(v_ids)) t
     where r.id = t.id
       and r.r1_bot_id is null
       and r.r1_bot_resolved_at is null
       and r.starts_used = 0
       and r.status in ('invited', 'in_progress')
       and r.expires_at > now()
    returning r.id, r.r1_bot_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('round_id', tied.id, 'bot_id', tied.r1_bot_id)
                            order by tied.id), '[]'::jsonb)
    into v_rounds
    from tied;
  perform pg_catalog.set_config('screening_v2.r1_bot_tie_change', 'off', true);

  return jsonb_build_object('status', 'ok', 'tied', jsonb_array_length(v_rounds), 'rounds', v_rounds);
end;
$$;

-- The worker's ledger (design 2.6). Upserts when the session is a browser session of an R1 round
-- pinned to p_ledger->>'bot_version_id' (the version id alone; no sha is compared), and p_seq is
-- newer than the stored one. A live session is always accepted; a completed or failed one for 10
-- minutes after it ended. Answers ok (+created) | ignored (stale seq) | invalid | session_mismatch |
-- session_closed.
create or replace function screening_v2.r1_structured_record_run(
  p_session_id uuid,
  p_seq integer,
  p_final boolean,
  p_ledger jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_session screening_v2.call_sessions%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
  v_version_text text;
  v_created boolean;
begin
  if p_session_id is null or p_seq is null or p_seq < 1 or p_ledger is null
     or jsonb_typeof(p_ledger) <> 'object' or octet_length(p_ledger::text) > 49152 then
    return jsonb_build_object('status', 'invalid');
  end if;
  v_version_text := p_ledger->>'bot_version_id';
  if v_version_text is null
     or v_version_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('status', 'invalid');
  end if;

  select * into v_session from screening_v2.call_sessions where id = p_session_id;
  if not found or v_session.mode is distinct from 'browser' or v_session.interview_round_id is null then
    return jsonb_build_object('status', 'session_mismatch');
  end if;
  select * into v_round from screening_v2.interview_rounds where id = v_session.interview_round_id;
  if not found or v_round.r1_bot_version_id is distinct from v_version_text::uuid then
    return jsonb_build_object('status', 'session_mismatch');
  end if;
  if v_session.status not in ('created', 'waiting', 'in_progress')
     and not (v_session.status in ('completed', 'failed')
              and coalesce(v_session.ended_at, v_session.updated_at) > now() - interval '10 minutes') then
    return jsonb_build_object('status', 'session_closed');
  end if;

  insert into screening_v2.r1_structured_runs
    (session_id, round_id, bot_version_id, seq, final, ledger)
  values
    (p_session_id, v_round.id, v_round.r1_bot_version_id, p_seq, coalesce(p_final, false), p_ledger)
  on conflict (session_id) do update
     -- `final` is sticky: once a session's ledger is final, a later checkpoint never clears it.
     set seq = excluded.seq, final = screening_v2.r1_structured_runs.final or excluded.final,
         ledger = excluded.ledger, updated_at = now()
   where screening_v2.r1_structured_runs.seq < excluded.seq
  returning (xmax = 0) into v_created;
  if v_created is null then
    return jsonb_build_object('status', 'ignored');
  end if;
  return jsonb_build_object('status', 'ok', 'created', v_created);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Row level security, privileges, comments.
-- ---------------------------------------------------------------------------------------------
-- RLS on, no policy: staff never read these tables directly; the API (service role) authorizes in
-- code (0115 pattern). service_role gets exactly what its writers need (no TRUNCATE, which would skip
-- the version trigger): bots are created and duplicated by the API and autosaved through a column-level
-- UPDATE grant; versions, attachments and ledgers are written only by the functions above;
-- preparations by the API's prepare job.
alter table screening_v2.r1_bots enable row level security;
alter table screening_v2.r1_bot_versions enable row level security;
alter table screening_v2.r1_bot_job_attachments enable row level security;
alter table screening_v2.r1_round_preparations enable row level security;
alter table screening_v2.r1_structured_runs enable row level security;

revoke all on screening_v2.r1_bots, screening_v2.r1_bot_versions, screening_v2.r1_bot_job_attachments,
  screening_v2.r1_round_preparations, screening_v2.r1_structured_runs
  from public, anon, authenticated;
revoke all on screening_v2.r1_bots, screening_v2.r1_bot_versions, screening_v2.r1_bot_job_attachments,
  screening_v2.r1_round_preparations, screening_v2.r1_structured_runs
  from service_role;
grant select, insert on screening_v2.r1_bots to service_role;
-- UPDATE only on what the builder API saves directly (autosave, settings, rename). status,
-- latest_version_id, archived_at / archived_by, owner_id and created_* change only inside the functions.
grant update (name, role_name, job_description, candidate_facts, max_minutes, draft_script, draft_scorecard,
              draft_revision, draft_valid, updated_at, updated_by)
  on screening_v2.r1_bots to service_role;
grant select on screening_v2.r1_bot_versions to service_role;
grant select on screening_v2.r1_bot_job_attachments to service_role;
grant select, insert, update, delete on screening_v2.r1_round_preparations to service_role;
grant select on screening_v2.r1_structured_runs to service_role;

-- Trigger functions: no API role. The two internal helpers (called only inside the functions above):
-- no API role at all, service_role included (the 0001 default privileges would otherwise hand it
-- EXECUTE; the 0143 r1_meet_public_day_count precedent).
revoke all on function screening_v2.prevent_r1_bot_version_mutation() from public, anon, authenticated;
revoke all on function screening_v2.reject_interview_round_bot_pin_change() from public, anon, authenticated;
revoke all on function screening_v2.r1_structured_round_job(uuid) from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_structured_version_personalises(jsonb) from public, anon, authenticated, service_role;

-- The RPCs: service_role only.
revoke all on function screening_v2.r1_bot_publish(uuid, integer, text, text, jsonb, boolean, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_publish(uuid, integer, text, text, jsonb, boolean, uuid)
  to service_role;
revoke all on function screening_v2.r1_bot_set_status(uuid, text, uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_set_status(uuid, text, uuid) to service_role;
revoke all on function screening_v2.r1_bot_archive(uuid, uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_archive(uuid, uuid) to service_role;
revoke all on function screening_v2.r1_bot_attach_job(uuid, text, text, boolean, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_attach_job(uuid, text, text, boolean, uuid) to service_role;
revoke all on function screening_v2.r1_bot_detach_job(text, boolean, uuid, uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_detach_job(text, boolean, uuid, uuid) to service_role;
revoke all on function screening_v2.r1_bot_booked_count(text) from public, anon, authenticated;
grant execute on function screening_v2.r1_bot_booked_count(text) to service_role;
revoke all on function screening_v2.r1_send_round_with_bot(uuid, uuid, uuid, text, text, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_send_round_with_bot(uuid, uuid, uuid, text, text, timestamptz, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.r1_structured_bot_for_round(uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_bot_for_round(uuid) to service_role;
revoke all on function screening_v2.r1_structured_pin_round(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_pin_round(uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.r1_structured_return_start(uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_return_start(uuid) to service_role;
revoke all on function screening_v2.r1_structured_sweep_rounds(integer) from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_sweep_rounds(integer) to service_role;
revoke all on function screening_v2.r1_structured_tie_rounds(uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_tie_rounds(uuid[]) to service_role;
revoke all on function screening_v2.r1_structured_record_run(uuid, integer, boolean, jsonb)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_structured_record_run(uuid, integer, boolean, jsonb) to service_role;

comment on table screening_v2.r1_bots is
  'Structured Lexy bots (0233): the draft script, scorecard and spoken settings, status draft | live | '
  'archived, owner. Written by the API (create, autosave, duplicate) and the r1_bot_* functions.';
comment on table screening_v2.r1_bot_versions is
  'Immutable published copies of a structured bot (script + scorecard + spoken settings), made only by '
  'r1_bot_publish. A pinned round keeps its version for ever. content_sha and scorecard_sha are '
  'SHA-256 of canonical JSON computed by the API.';
comment on table screening_v2.r1_bot_job_attachments is
  'One interview bot per Ashby job (live row = detached_at null), keyed on the Ashby job id. Written '
  'only by r1_bot_attach_job / r1_bot_detach_job; detached rows are history.';
comment on table screening_v2.r1_round_preparations is
  'Per-round personalised questions of a pinned or tied version, written by the API prepare job. '
  'Holds question text only, never resume text.';
comment on table screening_v2.r1_structured_runs is
  'The structured interview ledger per R1 session (topic statuses, follow-ups, turn spans), newest '
  'seq wins. Written only by r1_structured_record_run.';
comment on column screening_v2.interview_rounds.r1_bot_id is
  '0233: the structured bot of the round: the tie before the pin, the bot after it. Null = role-play.';
comment on column screening_v2.interview_rounds.r1_bot_version_id is
  '0233: the pinned r1_bot_versions row; set with r1_bot_resolved_at just before the first admission, '
  'never changed after.';
comment on column screening_v2.interview_rounds.r1_bot_resolved_at is
  '0233: when the pin was fixed (r1_structured_pin_round).';
comment on column screening_v2.interview_rounds.r1_bot_tie_source is
  '0233: who tied the round before the pin: send (a dashboard send with a bot) or job (an attachment '
  'of the round''s job, at attach or by the tie sweep). Null when untied.';
comment on column screening_v2.interview_round_attempts.r1_start_returned_at is
  '0233: set once when the start was given back because the worker could not run the pinned structured '
  'interview (r1_structured_return_start).';
comment on function screening_v2.r1_bot_publish(uuid, integer, text, text, jsonb, boolean, uuid) is
  '0233: publish the draft. Answers ok (+version, version_id, created, bot_status) | actor_required | '
  'invalid_request | bot_not_found | archived | revision_conflict (+revision) | draft_invalid | '
  'max_minutes_over_limit | spoken_mismatch. spoken is built from the bot''s columns. Same latest sha: '
  'no new version. Service-role only.';
comment on function screening_v2.r1_bot_set_status(uuid, text, uuid) is
  '0233: take a bot offline (p_status draft only). Answers ok (+changed, bot_status) | actor_required | '
  'invalid_status | bot_not_found | bot_archived | attached_to_jobs. Service-role only.';
comment on function screening_v2.r1_bot_archive(uuid, uuid) is
  '0233: archive a bot. Answers ok (+already_archived) | actor_required | bot_not_found | '
  'attached_to_jobs. Service-role only.';
comment on function screening_v2.r1_bot_attach_job(uuid, text, text, boolean, uuid) is
  '0233: attach a live bot to an Ashby job and tie the job''s unstarted rounds (source job). Answers ok '
  '(+attachment_id, bot_id, replaced_bot_id, tied) | unchanged (+attachment_id, bot_id) | job_has_bot '
  '(+bot_id, bot_name) | actor_required | invalid_request | bot_not_found | bot_archived | bot_not_live | '
  'no_live_mapping. The API checks the switch and the public slot rule first. Service-role only.';
comment on function screening_v2.r1_bot_detach_job(text, boolean, uuid, uuid) is
  '0233: detach the job''s bot; without keep_booked, unties the job''s unpinned rounds tied by a job '
  'attachment. Answers ok (+detached, bot_id, kept, untied) | not_attached (+detached false, kept 0, '
  'untied 0) | bot_mismatch (+bot_id, when p_expected_bot_id is another bot; nothing changed) | '
  'actor_required | invalid_request. Service-role only.';
comment on function screening_v2.r1_bot_booked_count(text) is
  '0233: read only. Live, unpinned, tied rounds of a job: {status, booked, job_tied, send_tied}. '
  'Service-role only.';
comment on function screening_v2.r1_send_round_with_bot(uuid, uuid, uuid, text, text, timestamptz, uuid, timestamptz) is
  '0233: bot checks, then the unchanged r1_send_round, then the send tie, in one transaction. Answers '
  'r1_send_round''s answer (+bot_id on ok) | bot_not_found | bot_archived | bot_not_live. Service-role only.';
comment on function screening_v2.r1_structured_bot_for_round(uuid) is
  '0233: stable, read only, no lock. {bot_id, version_id} of the pinned, tied or job-attached bot of a '
  'round, or null. Service-role only.';
comment on function screening_v2.r1_structured_pin_round(uuid, uuid, timestamptz) is
  '0233: pin a round to a bot''s latest version just before its first admission; locks the round only. '
  'Answers ok (+already, bot_id, version_id, resolved_at) | already_pinned (+bot_id, version_id) | '
  'invalid_request | round_not_found | round_started | round_not_live | round_expired | bot_mismatch '
  '(+bot_id) | bot_not_found | bot_has_no_version. Service-role only.';
comment on function screening_v2.r1_structured_return_start(uuid) is
  '0233: give one start back for an uncounted attempt of a pinned structured round with no candidate '
  'turn, once. Answers {status ok, returned, reason?} | attempt_not_found. Service-role only.';
comment on function screening_v2.r1_structured_sweep_rounds(integer) is
  '0233: read only. Rows (part tie | prepare, round_id, bot_id, bot_version_id), at most p_limit per '
  'part. Service-role only.';
comment on function screening_v2.r1_structured_tie_rounds(uuid[]) is
  '0233: tie still-untied, unstarted, live rounds to their job''s attached bot (source job). Answers '
  '{status ok, tied, rounds:[{round_id, bot_id}]}. Service-role only.';
comment on function screening_v2.r1_structured_record_run(uuid, integer, boolean, jsonb) is
  '0233: upsert the worker''s ledger for a session of a round pinned to the ledger''s version, newer seq '
  'only. Answers ok (+created) | ignored | invalid | session_mismatch | session_closed. Service-role only.';
comment on function screening_v2.r1_structured_round_job(uuid) is
  '0233 internal: the external_job_id of the application link of the round''s newest Meet booking.';
comment on function screening_v2.r1_structured_version_personalises(jsonb) is
  '0233 internal: true when a script has a topic with personalise true.';

notify pgrst, 'reload schema';
