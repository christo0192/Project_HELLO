-- 0237 (M047, Ask Hiku): the thumbs up / thumbs down a staff member gives one Hiku reply. Nothing reads or writes
-- this table until the API ships the feedback routes; with HIKU_ENABLED unset no route touches it.
--
-- WHY (owner, 2026-12-23, his item "4"). "Thumbs up and down on each reply, plus a fixed test set run before
-- every Hiku change. There is no feedback button today, so with nine users we only hear about a bad answer if
-- someone tells you. Bad answers would feed the test set."
--
-- WHAT. One new table in screening_v2, service-role only:
--   * hiku_reply_ratings  one row per (user, Hiku reply): the rating ('up' or 'down'), an optional note on a
--                         'down' (at most 500 characters), the reply's place in its chat (message id and seq),
--                         the turn that wrote it when known, the model the turn reported, the engine that ran
--                         it ('step' or 'continuous'), the "My Hiku agent" in use when there was one (id and
--                         the name it had), and created / updated times. Pressing the same rating again deletes
--                         the row (there is no "cleared" state to keep).
--   * hiku_reply_ratings_guard()  SECURITY INVOKER, search_path pinned, executable by nobody directly; only its
--                         trigger calls it. On INSERT it refuses a message that is not a Hiku text reply in that
--                         chat, or a chat the user does not own (P0001, hiku_rating_not_reply), and writes the
--                         reply's real seq and the database's now() over whatever the API sent. On UPDATE it freezes who, which chat,
--                         which message and when it was created (P0001, hiku_rating_frozen) and moves updated_at.
--
-- PRIVACY. Chats are private to their owner; a rating is the one thing a user hands to HIKU admins on purpose, and
-- the page says so beside the buttons. The API's admin read joins the rated reply (and the question before it) to
-- the rating at read time: this table never copies chat text. The note is staff-written.
--
-- KEYS. message_id keys to hiku_messages(id) ON DELETE CASCADE: when a retention step removes a chat's messages the
-- rating goes with them, so no rating outlives the text it was about. conversation_id, turn_id and agent_id are
-- plain uuids (no key): the guard checks the conversation, a turn or an agent may be gone later. Creating the key
-- takes a SHARE ROW EXCLUSIVE lock on hiku_messages for the length of this transaction (the new table is empty, so
-- it is milliseconds); lock_timeout below makes it give up, not queue, if hiku_messages is busy.
--
-- GRANTS. As 0196 and 0202: revoke everything from public, anon, authenticated AND service_role, then grant
-- service_role select, insert, update, delete only (no truncate). RLS on, no policy: the browser never reaches
-- these rows; the API reads and writes them with the service role and puts the signed-in user in every query.
--
-- LOCKS. Only new objects are created; no existing table, row, trigger, index, policy or grant is touched apart
-- from the key above. Re-runnable: every statement is IF NOT EXISTS, OR REPLACE or idempotent. Additive and
-- forward-only. See hiku-reply-ratings-migration.test.ts.
set local lock_timeout = '10s';

create table if not exists screening_v2.hiku_reply_ratings (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null,
  conversation_id uuid not null,
  message_id      uuid not null references screening_v2.hiku_messages (id) on delete cascade,
  message_seq     bigint not null,
  turn_id         uuid null,
  rating          text not null,
  note            text null,
  model_reported  text null,
  engine          text null,
  agent_id        uuid null,
  agent_name      text null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint uq_hiku_reply_ratings_user_message unique (user_id, message_id),
  constraint chk_hiku_reply_ratings_rating check (rating in ('up', 'down')),
  constraint chk_hiku_reply_ratings_seq check (message_seq > 0),
  -- A note belongs to a 'down'; one line of at most 500 characters.
  constraint chk_hiku_reply_ratings_note check (
    note is null or (
      rating = 'down'
      and length(note) between 1 and 500 and note ~ '[^[:space:]]' and note !~ '[[:cntrl:]]'
    )
  ),
  constraint chk_hiku_reply_ratings_model check (model_reported is null or length(model_reported) between 1 and 100),
  constraint chk_hiku_reply_ratings_engine check (engine is null or engine in ('step', 'continuous')),
  constraint chk_hiku_reply_ratings_agent_name check (
    agent_name is null or (length(agent_name) between 1 and 40 and agent_name !~ '[[:cntrl:]]')
  ),
  constraint chk_hiku_reply_ratings_times check (updated_at >= created_at)
);

-- The admin read: newest first, by rating. (The unique key above serves "this user's rating of this reply".)
create index if not exists idx_hiku_reply_ratings_recent
  on screening_v2.hiku_reply_ratings (updated_at desc, id desc);
create index if not exists idx_hiku_reply_ratings_rating_recent
  on screening_v2.hiku_reply_ratings (rating, updated_at desc, id desc);
-- A chat's ratings for one user (drawn with the chat's messages), and the key's cascade.
create index if not exists idx_hiku_reply_ratings_chat
  on screening_v2.hiku_reply_ratings (user_id, conversation_id);
create index if not exists idx_hiku_reply_ratings_message
  on screening_v2.hiku_reply_ratings (message_id);

-- ═══════════════════════════════════════════════════════════════════════
-- Guard: only a Hiku text reply of the user's own chat; frozen identity
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.hiku_reply_ratings_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  r record;
begin
  if tg_op = 'UPDATE' then
    if new.user_id is distinct from old.user_id
       or new.conversation_id is distinct from old.conversation_id
       or new.message_id is distinct from old.message_id
       or new.created_at is distinct from old.created_at then
      raise exception 'hiku_rating_frozen: rating %', old.id using errcode = 'P0001';
    end if;
    new.message_seq := old.message_seq;
    new.updated_at := greatest(now(), old.created_at);
    return new;
  end if;
  select m.seq, m.author, m.kind, c.owner_id
    into r
    from screening_v2.hiku_messages m
    join screening_v2.hiku_conversations c on c.id = m.conversation_id
   where m.id = new.message_id and m.conversation_id = new.conversation_id;
  if not found or r.author <> 'hiku' or r.kind <> 'text' or r.owner_id <> new.user_id then
    raise exception 'hiku_rating_not_reply: message %', new.message_id using errcode = 'P0001';
  end if;
  new.message_seq := r.seq;
  -- The times are the database's, whatever the caller sent.
  new.created_at := now();
  new.updated_at := now();
  return new;
end;
$$;

create or replace trigger trg_hiku_reply_ratings_guard
  before insert or update on screening_v2.hiku_reply_ratings
  for each row execute function screening_v2.hiku_reply_ratings_guard();

-- ═══════════════════════════════════════════════════════════════════════
-- Access: row level security on, no policy, service_role select / insert / update / delete only
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.hiku_reply_ratings enable row level security;
revoke all on screening_v2.hiku_reply_ratings from public, anon, authenticated;
revoke all on screening_v2.hiku_reply_ratings from service_role;
grant select, insert, update, delete on screening_v2.hiku_reply_ratings to service_role;

-- Only the trigger calls it.
revoke all on function screening_v2.hiku_reply_ratings_guard() from public, anon, authenticated;

comment on table screening_v2.hiku_reply_ratings is
  'M047: a staff member''s thumbs up / down on one Hiku reply, with an optional note on a down. One row per (user, reply); pressing the same rating again deletes it. Shared with HIKU admins on purpose (the page says so); never copies chat text.';

-- PostgREST must see the new table at once.
notify pgrst, 'reload schema';
