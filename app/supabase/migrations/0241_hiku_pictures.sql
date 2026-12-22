-- 0241: Ask Hiku pasted pictures (M047): the pictures a staff member pastes into a chat, kept with the chat.
--
-- WHY. The model reads a pasted screenshot, photo or chart as a native image. The page uploads each picture first
-- (after shrinking it in the browser), the message then names the pictures it carries, and the engine reads the
-- bytes back to hand them to the model. Nothing in the existing Hiku tables can hold bytes: hiku_attachments keeps
-- the TEXT of a job description, hiku_messages a card of at most 64 KiB.
--
-- WHAT. One new table, nothing else (R5: no existing table is altered, no function, no trigger):
--   hiku_pictures   one row per picture: its chat and owner, the real type (png, jpeg or webp, read from the
--                   bytes by the API, never the declared type), size in bytes and pixels, sha256, the scanner's
--                   verdict (only clean pictures are ever stored), the bytes, and `claimed_by`: the client id of
--                   the latest message that carries it (null while it waits for its message; a Retry may send the
--                   same picture in a later message of the same chat). There is no file name column: a name is
--                   never kept.
-- The pictures may show candidate data (a pasted table): service_role only, RLS on with no policy, read only by id
-- together with the owner and the chat (the API route answers the chat's owner and nobody else), deleted with the
-- chat (the 180 day retention). Never logged. Owner checks are in every API query.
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
  created_at      timestamptz not null default now(),
  constraint chk_hiku_pictures_mime check (mime in ('image/png', 'image/jpeg', 'image/webp')),
  constraint chk_hiku_pictures_bytes check (bytes between 1 and 5242880 and octet_length(data) = bytes),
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

comment on table screening_v2.hiku_pictures is
  '0241: Ask Hiku pasted pictures (png, jpeg or webp, scanned clean, at most 5 MiB), kept with the chat. May show '
  'candidate data: service_role only, read only with the owner and the chat, deleted with the chat. Never logged.';

notify pgrst, 'reload schema';
