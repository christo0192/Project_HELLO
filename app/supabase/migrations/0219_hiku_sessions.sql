-- 0219: Ask Hiku continuous runs (calibration slice 2): the CLI session of each chat, stored between questions.
--
-- WHY. The brain machine stops between questions, so the CLI's session file (the chat's memory: earlier
-- lookups and replies) goes back to the API after each question and is restored for the next one.
--
-- WHAT. Two new tables (R5: no existing table is altered) and two functions:
--   hiku_sessions             one row per chat: the session's id, the CLI version that wrote it, its gzip data
--                             (base64 text, at most 6 MiB), size, sha256, the run's cumulative cost (billing is
--                             the difference), the last message seq it covers, last use. Deleted with the chat.
--   hiku_session_candidates   which candidates a session names (from tool args and results), so a candidate's
--                             erasure can delete every session that may hold them.
--   hiku_session_erase_candidate(candidate)   deletes those sessions (the chat rebuilds from its messages).
--   hiku_sessions_drop_idle(before)           deletes sessions idle since before (30 days, the sweeper).
-- The session holds candidate data: service_role only, RLS on with no policy, never logged.
-- Owner checks are in every API query (owner_id = the signed-in user), as for the chat.
-- ADDITIVE: new tables and functions only; no row is written. Rollback: deploy the previous API (it never
-- reads these); the tables can be dropped later.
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

create table if not exists screening_v2.hiku_session_candidates (
  conversation_id uuid not null references screening_v2.hiku_sessions(conversation_id) on delete cascade,
  candidate_id    uuid not null,
  primary key (conversation_id, candidate_id)
);
create index if not exists idx_hiku_session_candidates_candidate on screening_v2.hiku_session_candidates (candidate_id);

alter table screening_v2.hiku_sessions enable row level security;
alter table screening_v2.hiku_session_candidates enable row level security;
revoke all on screening_v2.hiku_sessions from public, anon, authenticated, service_role;
revoke all on screening_v2.hiku_session_candidates from public, anon, authenticated, service_role;
grant select, insert, update, delete on screening_v2.hiku_sessions to service_role;
grant select, insert, update, delete on screening_v2.hiku_session_candidates to service_role;

create or replace function screening_v2.hiku_session_erase_candidate(p_candidate_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer := 0;
begin
  if p_candidate_id is null then
    raise exception 'hiku_session_erase_arguments' using errcode = '22023';
  end if;
  delete from screening_v2.hiku_sessions s
   where s.conversation_id in (select c.conversation_id from screening_v2.hiku_session_candidates c where c.candidate_id = p_candidate_id);
  get diagnostics v_n = row_count;
  return v_n;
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

revoke all on function screening_v2.hiku_session_erase_candidate(uuid) from public, anon, authenticated;
revoke all on function screening_v2.hiku_sessions_drop_idle(timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.hiku_session_erase_candidate(uuid) to service_role;
grant execute on function screening_v2.hiku_sessions_drop_idle(timestamptz) to service_role;

comment on table screening_v2.hiku_sessions is
  '0219: Ask Hiku continuous runs: the CLI session of a chat between questions (gzip, base64). Holds candidate '
  'data: service_role only, deleted with the chat, by a candidate''s erasure (hiku_session_erase_candidate) and '
  'after 30 idle days (hiku_sessions_drop_idle). Never logged.';
comment on table screening_v2.hiku_session_candidates is
  '0219: the candidates a stored session names, for the erasure.';

notify pgrst, 'reload schema';
