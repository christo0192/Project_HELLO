-- 0202 (M047 slice M, dark): Ask Hiku's hiring memory and each user's own "My Hiku agents". Nothing reads or
-- writes these tables until the API ships the slice and HIKU_MEMORY_ENABLED / HIKU_USER_AGENTS_ENABLED are set
-- (both default off); with the switches unset no route touches them.
--
-- WHY (owner, ruling R71). "4. yes" to a hiring memory and "5. yes and make it customisable and shown by each
-- user as per the account. so that they can create their own hiku agent and save it under their accoutn and use
-- it when they need." Design C:\tmp\m047\design-r71.md, slice M (M2, M3).
--
-- WHAT. Three new tables, all in screening_v2, all service-role only:
--   * hiku_memories      one thing the user asked Hiku to remember (kind, subject, at most 400 characters).
--                        Private to its owner: no other user's chat reads it, admins included. At most 200 per
--                        owner, held by a trigger under a per-owner lock, so parallel saves cannot pass it.
--   * hiku_user_agents   one saved "My Hiku agent": name (unique per owner among the ones in use), icon and
--                        colour from fixed sets, description, instructions, up to four input labels, answer
--                        style, the six allowed areas (each true or false), a starter line, last used,
--                        archived_at and a version for edits. At most 50 in use and 100 in all per owner, held
--                        by the same kind of trigger.
--   * hiku_chat_agents   which of the owner's agents answers in which of the owner's chats (one per chat). The
--                        trigger refuses a chat or an agent of somebody else, and an archived agent.
--   Functions (SECURITY INVOKER, search_path pinned, executable by nobody directly; only their triggers call
--   them): hiku_memories_guard, hiku_user_agents_guard, hiku_chat_agents_guard. Each raises SQLSTATE P0001
--   with a stable message word (hiku_memory_limit, hiku_agent_limit, hiku_agent_total_limit,
--   hiku_owner_frozen, hiku_chat_agent_not_owner, hiku_chat_agent_archived).
--
-- GRANTS. As 0196: revoke everything from public, anon, authenticated AND service_role, then grant service_role
-- select, insert, update, delete only (no truncate). RLS on, no policy: the browser never reaches these rows;
-- the API reads and writes them with the service role and puts the signed-in owner in every query.
--
-- KEYS. No key points at an existing table: owner_id, source_conversation_id and hiku_chat_agents.conversation_id
-- are plain uuids (the chat-agent trigger reads hiku_conversations to check the owner, it does not key it). So
-- this file takes no lock on any existing table. hiku_chat_agents keys (agent_id, owner_id) to
-- hiku_user_agents (id, owner_id) and cascades with the agent: a row can never pair one owner's chat with
-- another owner's agent.
--
-- CONTENT. Memory text and agent instructions are staff-written. The API refuses protected characteristics,
-- secrets, medical or family facts and contact details in a memory before it is stored; a candidate's name may
-- be in one only when the user wrote it (the runbook says how to erase it). Nothing here is shown as markup.
--
-- LOCKS. Only new objects are created; no existing table, row, trigger, index, policy or grant is touched.
-- Re-runnable: every statement is IF NOT EXISTS, OR REPLACE or idempotent. Additive and forward-only. See
-- hiku-mine-migration.test.ts and app/supabase/tests/hiku_mine_assert.sql (scripts/test-hiku-mine.sh).
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 Hiring memory
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_memories (
  id                     uuid primary key default gen_random_uuid(),
  owner_id               uuid not null,
  kind                   text not null,
  subject                text not null default 'general',
  text                   text not null,
  source_conversation_id uuid null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint chk_hiku_memories_kind check (kind in ('preference', 'person', 'job', 'note')),
  constraint chk_hiku_memories_subject check (
    length(subject) between 1 and 80 and subject ~ '[^[:space:]]' and subject !~ '[[:cntrl:]]'
  ),
  constraint chk_hiku_memories_text check (
    length(text) between 1 and 400 and text ~ '[^[:space:]]' and text !~ '[[:cntrl:]]'
  ),
  constraint chk_hiku_memories_times check (updated_at >= created_at)
);

create index if not exists idx_hiku_memories_owner_recent
  on screening_v2.hiku_memories (owner_id, updated_at desc);
-- One copy of a memory per owner (case ignored): a second Save of the same card is refused, not doubled.
create unique index if not exists uq_hiku_memories_owner_text
  on screening_v2.hiku_memories (owner_id, lower(text));

-- ═══════════════════════════════════════════════════════════════════════
-- §2 My Hiku agents
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_user_agents (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null,
  name          text not null,
  icon          text not null default 'spark',
  colour        text not null default 'terracotta',
  description   text not null default '',
  instructions  text not null,
  inputs        jsonb not null default '[]'::jsonb,
  answer_style  text not null default 'short',
  areas         jsonb not null default
    '{"candidates": true, "agents": true, "calling": true, "ashby": true, "reports": true, "actions": false}'::jsonb,
  starter       text not null default '',
  last_used_at  timestamptz null,
  archived_at   timestamptz null,
  version       integer not null default 1,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint uq_hiku_user_agents_id_owner unique (id, owner_id),
  constraint chk_hiku_user_agents_name check (
    length(name) between 1 and 40 and name ~ '[^[:space:]]' and name !~ '[[:cntrl:]]'
  ),
  constraint chk_hiku_user_agents_icon check (
    icon in ('spark', 'briefcase', 'chart', 'people', 'calendar', 'phone', 'compass', 'note')
  ),
  constraint chk_hiku_user_agents_colour check (
    colour in ('terracotta', 'olive', 'blue', 'green', 'violet', 'ink')
  ),
  constraint chk_hiku_user_agents_description check (length(description) <= 120 and description !~ '[[:cntrl:]]'),
  constraint chk_hiku_user_agents_instructions check (
    length(instructions) between 1 and 4000 and instructions ~ '[^[:space:]]'
  ),
  constraint chk_hiku_user_agents_inputs check (
    jsonb_typeof(inputs) = 'array' and jsonb_array_length(inputs) <= 4 and octet_length(inputs::text) <= 2000
  ),
  constraint chk_hiku_user_agents_style check (answer_style in ('short', 'detailed', 'table')),
  constraint chk_hiku_user_agents_areas check (
    jsonb_typeof(areas) = 'object'
    -- Every key present (a missing key would make the typeof tests below NULL, which a CHECK lets pass).
    and areas ?& array['candidates', 'agents', 'calling', 'ashby', 'reports', 'actions']
    and jsonb_typeof(areas -> 'candidates') = 'boolean'
    and jsonb_typeof(areas -> 'agents') = 'boolean'
    and jsonb_typeof(areas -> 'calling') = 'boolean'
    and jsonb_typeof(areas -> 'ashby') = 'boolean'
    and jsonb_typeof(areas -> 'reports') = 'boolean'
    and jsonb_typeof(areas -> 'actions') = 'boolean'
    and (areas - array['candidates', 'agents', 'calling', 'ashby', 'reports', 'actions']) = '{}'::jsonb
  ),
  constraint chk_hiku_user_agents_starter check (length(starter) <= 200 and starter !~ '[[:cntrl:]]'),
  constraint chk_hiku_user_agents_version check (version >= 1),
  constraint chk_hiku_user_agents_times check (updated_at >= created_at)
);

-- One agent of a name per owner among the ones in use (case ignored); an archived one keeps its name free.
create unique index if not exists uq_hiku_user_agents_owner_name
  on screening_v2.hiku_user_agents (owner_id, lower(name))
  where archived_at is null;
create index if not exists idx_hiku_user_agents_owner_recent
  on screening_v2.hiku_user_agents (owner_id, archived_at, updated_at desc);

create table if not exists screening_v2.hiku_chat_agents (
  conversation_id uuid primary key,
  owner_id        uuid not null,
  agent_id        uuid not null,
  set_at          timestamptz not null default now(),
  constraint fk_hiku_chat_agents_agent foreign key (agent_id, owner_id)
    references screening_v2.hiku_user_agents (id, owner_id) on delete cascade
);

create index if not exists idx_hiku_chat_agents_agent
  on screening_v2.hiku_chat_agents (agent_id, owner_id);

-- ═══════════════════════════════════════════════════════════════════════
-- §3 Guards: limits under a per-owner lock, frozen owners, chat-agent ownership
-- ═══════════════════════════════════════════════════════════════════════
-- The lock is a transaction-level advisory lock on the owner: two parallel saves of one owner wait for each
-- other, and each statement after it reads a fresh snapshot (READ COMMITTED), so the count includes the
-- other's committed row. The limit can never be passed, whatever the API does.
create or replace function screening_v2.hiku_memories_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended('hiku_memories:' || new.owner_id::text, 0));
    if (select count(*) from screening_v2.hiku_memories m where m.owner_id = new.owner_id) >= 200 then
      raise exception 'hiku_memory_limit: at most 200 memories per account' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if new.owner_id is distinct from old.owner_id or new.created_at is distinct from old.created_at then
    raise exception 'hiku_owner_frozen: memory %', old.id using errcode = 'P0001';
  end if;
  new.updated_at := greatest(now(), old.created_at);
  return new;
end;
$$;

create or replace trigger trg_hiku_memories_guard
  before insert or update on screening_v2.hiku_memories
  for each row execute function screening_v2.hiku_memories_guard();

create or replace function screening_v2.hiku_user_agents_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if tg_op = 'UPDATE' then
    if new.owner_id is distinct from old.owner_id or new.created_at is distinct from old.created_at then
      raise exception 'hiku_owner_frozen: agent %', old.id using errcode = 'P0001';
    end if;
    -- An edit (the API bumps the version) or an archive / restore moves updated_at; marking it used does not.
    if new.version is distinct from old.version or new.archived_at is distinct from old.archived_at then
      new.updated_at := greatest(now(), old.created_at);
    else
      new.updated_at := old.updated_at;
    end if;
    -- Only a restore (archived -> in use) can raise the in-use count.
    if not (old.archived_at is not null and new.archived_at is null) then
      return new;
    end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('hiku_user_agents:' || new.owner_id::text, 0));
  if tg_op = 'INSERT'
     and (select count(*) from screening_v2.hiku_user_agents a where a.owner_id = new.owner_id) >= 100 then
    raise exception 'hiku_agent_total_limit: at most 100 agents per account, archived ones included'
      using errcode = 'P0001';
  end if;
  if new.archived_at is null
     and (select count(*) from screening_v2.hiku_user_agents a
           where a.owner_id = new.owner_id and a.archived_at is null and a.id <> new.id) >= 50 then
    raise exception 'hiku_agent_limit: at most 50 agents in use per account' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace trigger trg_hiku_user_agents_guard
  before insert or update on screening_v2.hiku_user_agents
  for each row execute function screening_v2.hiku_user_agents_guard();

create or replace function screening_v2.hiku_chat_agents_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if not exists (
    select 1 from screening_v2.hiku_conversations c
     where c.id = new.conversation_id and c.owner_id = new.owner_id
  ) then
    raise exception 'hiku_chat_agent_not_owner: chat %', new.conversation_id using errcode = 'P0001';
  end if;
  if exists (
    select 1 from screening_v2.hiku_user_agents a
     where a.id = new.agent_id and a.owner_id = new.owner_id and a.archived_at is not null
  ) then
    raise exception 'hiku_chat_agent_archived: agent %', new.agent_id using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace trigger trg_hiku_chat_agents_guard
  before insert or update on screening_v2.hiku_chat_agents
  for each row execute function screening_v2.hiku_chat_agents_guard();

-- ═══════════════════════════════════════════════════════════════════════
-- §4 Access: row level security on, no policy, service_role select / insert / update / delete only
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.hiku_memories enable row level security;
revoke all on screening_v2.hiku_memories from public, anon, authenticated;
revoke all on screening_v2.hiku_memories from service_role;
grant select, insert, update, delete on screening_v2.hiku_memories to service_role;

alter table screening_v2.hiku_user_agents enable row level security;
revoke all on screening_v2.hiku_user_agents from public, anon, authenticated;
revoke all on screening_v2.hiku_user_agents from service_role;
grant select, insert, update, delete on screening_v2.hiku_user_agents to service_role;

alter table screening_v2.hiku_chat_agents enable row level security;
revoke all on screening_v2.hiku_chat_agents from public, anon, authenticated;
revoke all on screening_v2.hiku_chat_agents from service_role;
grant select, insert, update, delete on screening_v2.hiku_chat_agents to service_role;

-- Only the triggers call them.
revoke all on function screening_v2.hiku_memories_guard() from public, anon, authenticated;
revoke all on function screening_v2.hiku_user_agents_guard() from public, anon, authenticated;
revoke all on function screening_v2.hiku_chat_agents_guard() from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════
-- §5 Comments
-- ═══════════════════════════════════════════════════════════════════════
comment on table screening_v2.hiku_memories is
  'M047 slice M: what one user asked Ask Hiku to remember. Private to owner_id (no other chat reads it, admins included); at most 200 per owner (trigger). Saved only by the user''s own click.';
comment on table screening_v2.hiku_user_agents is
  'M047 slice M: one user''s own "My Hiku agents". Private to owner_id; at most 50 in use and 100 in all per owner (trigger). Instructions never widen what the user or the switches allow.';
comment on table screening_v2.hiku_chat_agents is
  'M047 slice M: which of the owner''s agents answers in which of the owner''s chats (trigger: same owner, agent in use).';

-- PostgREST must see the new tables at once.
notify pgrst, 'reload schema';
