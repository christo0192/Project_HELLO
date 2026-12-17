-- 0220: Ask Hiku continuous runs (calibration slice 2): the CLI session of each chat, stored between questions.
--
-- WHY. The brain machine stops between questions, so the CLI's session file (the chat's memory: earlier
-- lookups and replies) goes back to the API after each question and is restored for the next one.
--
-- WHAT. Two new tables (R5: no existing table is altered) and four functions:
--   hiku_sessions        one row per chat: the session's id, the CLI version that wrote it, its gzip data
--                        (base64 text, at most 6 MiB), size, sha256, the run's cumulative cost (billing is the
--                        difference), the last message seq it covers, last use. Deleted with the chat.
--   hiku_session_epoch   one row: a counter raised by every candidate erasure.
--   hiku_sessions_erase_all()   on ANY candidate erasure: raises the epoch and deletes every stored session. A
--                        session is only a cache and may know a person by things that carry no HIKU id (an
--                        Ashby read, a name in a note or a transcript), so all of them go; chats rebuild from
--                        their messages.
--   hiku_session_put(..., p_epoch)   stores a session only if no erasure happened since the run read the epoch
--                        at its start (both functions lock the epoch row, so an erasure can never fall between
--                        the check and the write), and only for the chat's own owner.
--   hiku_sessions_drop_idle(before)  deletes sessions idle since before (30 days, the sweeper).
-- The session holds candidate data: service_role only (read and delete; writes only through the function),
-- RLS on with no policy, never logged. Owner checks are in every API query (owner_id = the signed-in user).
-- ADDITIVE: new tables and functions only; one row written (the epoch). Rollback: deploy the previous API (it
-- never reads these); the tables can be dropped later.
set local lock_timeout = '10s';

create table if not exists screening_v2.hiku_sessions (
  conversation_id uuid primary key references screening_v2.hiku_conversations(id) on delete cascade,
  owner_id        uuid not null,
  session_id      uuid not null,
  cli_version     text not null,
  format          smallint not null default 1,
  data_b64        text not null,
  bytes           integer not null,
  sha256          text not null,
  cumulative_usd  numeric(12, 6) not null default 0,
  last_seq        bigint not null default 0,
  last_used_at    timestamptz not null default now(),
  created_at      timestamptz not null default now(),
  constraint chk_hiku_sessions_cli_version check (cli_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  constraint chk_hiku_sessions_format check (format = 1),
  constraint chk_hiku_sessions_data check (length(data_b64) between 1 and 6291456),
  constraint chk_hiku_sessions_bytes check (bytes between 0 and 268435456),
  constraint chk_hiku_sessions_sha check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_sessions_cost check (cumulative_usd >= 0),
  constraint chk_hiku_sessions_seq check (last_seq >= 0)
);
create index if not exists idx_hiku_sessions_idle on screening_v2.hiku_sessions (last_used_at);
create index if not exists idx_hiku_sessions_owner on screening_v2.hiku_sessions (owner_id);

create table if not exists screening_v2.hiku_session_epoch (
  id    smallint primary key default 1,
  epoch bigint not null default 0,
  constraint chk_hiku_session_epoch_one check (id = 1),
  constraint chk_hiku_session_epoch_value check (epoch >= 0)
);
insert into screening_v2.hiku_session_epoch (id, epoch) values (1, 0) on conflict (id) do nothing;

alter table screening_v2.hiku_sessions enable row level security;
alter table screening_v2.hiku_session_epoch enable row level security;
revoke all on screening_v2.hiku_sessions from public, anon, authenticated, service_role;
revoke all on screening_v2.hiku_session_epoch from public, anon, authenticated, service_role;
grant select, delete on screening_v2.hiku_sessions to service_role;
grant select on screening_v2.hiku_session_epoch to service_role;

create or replace function screening_v2.hiku_sessions_erase_all()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer := 0;
begin
  update screening_v2.hiku_session_epoch set epoch = epoch + 1 where id = 1;
  if not found then
    insert into screening_v2.hiku_session_epoch (id, epoch) values (1, 1);
  end if;
  delete from screening_v2.hiku_sessions s where s.conversation_id is not null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

create or replace function screening_v2.hiku_session_put(
  p_conversation_id uuid,
  p_owner_id uuid,
  p_session_id uuid,
  p_cli_version text,
  p_data_b64 text,
  p_bytes integer,
  p_sha256 text,
  p_cumulative_usd numeric,
  p_last_seq bigint,
  p_epoch bigint
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_epoch bigint;
begin
  if p_conversation_id is null or p_owner_id is null or p_session_id is null or p_epoch is null then
    raise exception 'hiku_session_put_arguments' using errcode = '22023';
  end if;
  -- Shared lock on the epoch row: an erasure (which updates it) waits for this write, or this write waits
  -- for the erasure and then sees the new epoch.
  select e.epoch into v_epoch from screening_v2.hiku_session_epoch e where e.id = 1 for share;
  if v_epoch is distinct from p_epoch then
    return 'stale';
  end if;
  if not exists (select 1 from screening_v2.hiku_conversations c where c.id = p_conversation_id and c.owner_id = p_owner_id) then
    return 'not_owner';
  end if;
  insert into screening_v2.hiku_sessions as s
    (conversation_id, owner_id, session_id, cli_version, format, data_b64, bytes, sha256, cumulative_usd, last_seq, last_used_at)
  values
    (p_conversation_id, p_owner_id, p_session_id, p_cli_version, 1, p_data_b64, p_bytes, p_sha256, p_cumulative_usd, p_last_seq, now())
  on conflict (conversation_id) do update set
    session_id = excluded.session_id,
    cli_version = excluded.cli_version,
    data_b64 = excluded.data_b64,
    bytes = excluded.bytes,
    sha256 = excluded.sha256,
    cumulative_usd = excluded.cumulative_usd,
    last_seq = excluded.last_seq,
    last_used_at = excluded.last_used_at
  where s.owner_id = p_owner_id;
  return 'stored';
end;
$$;

create or replace function screening_v2.hiku_sessions_drop_idle(p_before timestamptz)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer := 0;
begin
  if p_before is null or p_before > now() - interval '1 day' then
    raise exception 'hiku_sessions_drop_idle_arguments' using errcode = '22023';
  end if;
  delete from screening_v2.hiku_sessions s where s.last_used_at < p_before;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function screening_v2.hiku_sessions_erase_all() from public, anon, authenticated;
revoke all on function screening_v2.hiku_session_put(uuid, uuid, uuid, text, text, integer, text, numeric, bigint, bigint) from public, anon, authenticated;
revoke all on function screening_v2.hiku_sessions_drop_idle(timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.hiku_sessions_erase_all() to service_role;
grant execute on function screening_v2.hiku_session_put(uuid, uuid, uuid, text, text, integer, text, numeric, bigint, bigint) to service_role;
grant execute on function screening_v2.hiku_sessions_drop_idle(timestamptz) to service_role;

comment on table screening_v2.hiku_sessions is
  '0220: Ask Hiku continuous runs: the CLI session of a chat between questions (gzip, base64). Holds candidate '
  'data: service_role only, written only by hiku_session_put, deleted with the chat, all of them on any candidate '
  'erasure (hiku_sessions_erase_all) and after 30 idle days (hiku_sessions_drop_idle). Never logged.';
comment on table screening_v2.hiku_session_epoch is
  '0220: one row, raised by every candidate erasure; a run whose epoch is older stores no session.';

notify pgrst, 'reload schema';
