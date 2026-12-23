-- 0241: Ask Hiku pasted pictures (M047): the pictures a staff member pastes into a chat, kept with the chat.
--
-- WHY. The model reads a pasted screenshot, photo or chart as a native image. The page uploads each picture first
-- (after shrinking it in the browser), the message then names the pictures it carries, and the engine reads the
-- bytes back to hand them to the model. Nothing in the existing Hiku tables can hold bytes: hiku_attachments keeps
-- the TEXT of a job description, hiku_messages a card of at most 64 KiB.
--
-- WHAT. One new table and one function (R5: no existing table is altered, no trigger):
--   hiku_pictures   one row per picture: its chat and owner, the real type (png, jpeg or webp, read from the
--                   bytes by the API, never the declared type), size in bytes (at most 3.5 MiB) and pixels, sha256,
--                   the scanner's verdict (only clean pictures are ever stored), the bytes, `claimed_by` (the client
--                   id of the message that carries it; null while it waits for its message) and `model_refused`
--                   (the model API refused a run that carried it: it is never sent again). There is no file name
--                   column: a name is never kept. A picture nobody sent is dropped after an hour (the API deletes
--                   it when it next counts the chat's waiting pictures).
--   hiku_pictures_erase_all()   on ANY candidate erasure: deletes EVERY stored picture, the way 0220's
--                   hiku_sessions_erase_all deletes every session. A pasted screenshot may show a candidate and a
--                   picture carries no HIKU id to select by person. The page then shows "This picture is no longer
--                   available" for the messages that carried them. SECURITY DEFINER, search_path pinned, executable
--                   by service_role only (declared and granted exactly as 0220's functions; nothing here needs a
--                   superuser).
-- The pictures may show candidate data: service_role only, RLS on with no policy, read only by id together with the
-- owner and the chat (the API route answers the chat's owner and nobody else). Never logged. Owner checks are in
-- every API query.
--
-- RETENTION. A chat's pictures go with the chat (ON DELETE CASCADE), but NO job deletes chats today (archiving a chat
-- only hides it; the 180 days in the Hiku tables' header are the intended retention, not a running job). So today a
-- picture is kept until a candidate erasure or until such a job exists. This file does not add one.
--
-- LOCKS. A new table with one key to hiku_conversations (as 0220's hiku_sessions): the key takes a brief SHARE ROW
-- EXCLUSIVE lock on that table while the empty table is made, so lock_timeout comes first. No row is written.
-- Idempotent: every statement can run twice. The migration role is not a superuser: nothing here needs one.
--
-- DEPLOY ORDER. The API deploys a little before migrations run: until this applies, a picture upload answers
-- "Pictures are not available right now" (the table is missing) and every text message works as before.
-- ROLLBACK. Deploy the previous API (it never reads this table); the table can be dropped later.
set local lock_timeout = '10s';

create table if not exists screening_v2.hiku_pictures (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references screening_v2.hiku_conversations(id) on delete cascade,
  owner_id        uuid not null,
  mime            text not null,
  bytes           integer not null,
  width           integer not null,
  height          integer not null,
  sha256          text not null,
  scan_status     text not null,
  data            bytea not null,
  claimed_by      uuid null,
  model_refused   boolean not null default false,
  created_at      timestamptz not null default now(),
  constraint chk_hiku_pictures_mime check (mime in ('image/png', 'image/jpeg', 'image/webp')),
  constraint chk_hiku_pictures_bytes check (bytes between 1 and 3670016 and octet_length(data) = bytes),
  constraint chk_hiku_pictures_size check (width between 1 and 4096 and height between 1 and 4096),
  constraint chk_hiku_pictures_sha256 check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_pictures_scan check (scan_status in ('clean'))
);

create index if not exists idx_hiku_pictures_conversation
  on screening_v2.hiku_pictures (conversation_id, created_at);

alter table screening_v2.hiku_pictures enable row level security;
revoke all on screening_v2.hiku_pictures from public, anon, authenticated;
revoke all on screening_v2.hiku_pictures from service_role;
grant select, insert, update, delete on screening_v2.hiku_pictures to service_role;

create or replace function screening_v2.hiku_pictures_erase_all()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer := 0;
begin
  delete from screening_v2.hiku_pictures p where p.id is not null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function screening_v2.hiku_pictures_erase_all() from public, anon, authenticated;
grant execute on function screening_v2.hiku_pictures_erase_all() to service_role;

comment on table screening_v2.hiku_pictures is
  '0241: Ask Hiku pasted pictures (png, jpeg or webp, scanned clean, at most 3.5 MiB), kept with the chat. May show '
  'candidate data: service_role only, read only with the owner and the chat, all of them deleted on any candidate '
  'erasure (hiku_pictures_erase_all). Deleted with the chat by cascade, but no job deletes chats yet. Never logged.';

notify pgrst, 'reload schema';
