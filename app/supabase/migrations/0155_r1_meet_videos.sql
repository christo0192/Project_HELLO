-- 0155 (M034/M035, Meet interview video; owner 2026-12-02: "ship it as switched on only"). A Google
-- Meet R1 interview has been recorded as AUDIO only (the worker records the LiveKit room, which a Meet
-- bridge fills with the meeting's mixed audio). Recall's bot now records the mixed Meet video (active
-- speaker, the bot's own audio included; API switch R1_MEET_VIDEO_ENABLED, a kill switch), and the
-- recording lane copies that MP4 into OUR private R2 bucket under the attempt's recording prefix, then
-- deletes it at Recall. The worker's audio recording stays the scored source and the fallback.
--
--   §1 screening_v2.interview_round_meet_videos: one row per Meet ATTEMPT session, keyed like
--      interview_round_recordings (composite FK (session_id, round_id) -> interview_round_attempts, ON
--      DELETE CASCADE), with the key pinned INSIDE the attempt's recording prefix
--      (`r1/<round>/<session>/meet-video.mp4`), so every existing erase of that prefix (retention,
--      consent withdrawal, DSAR, the purge outbox, the sweep's re-verify) removes our copy too.
--      Status: awaiting (the call is on or Recall is still processing) -> fetching -> ready | none (no
--      video to fetch: the switch was off, a create fell back to no video, or no recording row) |
--      failed (closed reason) ; deleted (the recording was erased). `recall_media_deleted_at` records
--      the Recall-side delete; the sweep sends it for every row still owing it (an alert after 24 h).
--      `upload_id` is Secret-class (never returned, never logged).
--   §2 screening_v2.r1_meet_video_recall_purge: an outbox of Recall-side deletes owed by a row that was
--      DELETED (a candidate delete or DSAR cascades it) before its Recall media was deleted.
--   §3 triggers (security definer, pinned search_path, EXECUTE revoked):
--        - open_r1_meet_video_row: when a Meet booking binds its attempt session (0142
--          r1_meet_bind_session sets r1_meet_bookings.session_id) and holds a Recall bot, the row is
--          created `awaiting` (idempotent). No row = nothing is fetched.
--        - erase_r1_meet_video_row: when the attempt's recording row becomes the `deleted`
--          tombstone (erase.ts, after the prefix purge), the video row becomes `deleted` too; it keeps
--          owing its Recall-side delete.
--        - purge_on_r1_meet_video_delete: a deleted row that still owes its Recall delete leaves an outbox row.
--   §90 privileges: both tables RLS on with no policy, closed to anon/authenticated/PUBLIC,
--      service_role select/insert/update/delete only (no truncate, no references).
--
-- Forward-only and re-runnable: `if not exists` tables, `create or replace` functions,
-- drop-if-exists then create triggers, re-stated grants. No existing table, function, row or
-- constraint changes; 0142's functions are not lifted (an AFTER trigger only reads the new row).
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. interview_round_meet_videos
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.interview_round_meet_videos (
  session_id uuid primary key,
  round_id uuid not null,
  booking_id uuid,
  recall_bot_id uuid not null,
  status text not null default 'awaiting'
    check (status in ('awaiting', 'fetching', 'ready', 'none', 'failed', 'deleted')),
  bucket text check (bucket is null or length(bucket) between 1 and 128),
  key text,
  -- SECRET: the multipart upload id is never returned to any client and never logged.
  upload_id text check (upload_id is null or length(upload_id) between 1 and 1024),
  bytes bigint check (bytes is null or bytes between 1 and 2147483648),
  sha256 text check (sha256 is null or sha256 ~ '^[a-f0-9]{64}$'),
  etag text check (etag is null or length(etag) between 1 and 256),
  content_type text check (content_type is null or content_type = 'video/mp4'),
  -- Recall's recordings[0].started_at: t=0 of the video, against the worker's started_at_ms.
  recording_started_at timestamptz,
  -- The container's own facts, when it states them (display only).
  duration_ms integer check (duration_ms is null or duration_ms between 1 and 86400000),
  width integer check (width is null or width between 16 and 8192),
  height integer check (height is null or height between 16 and 8192),
  attempts integer not null default 0 check (attempts between 0 and 1000),
  failure_reason text check (failure_reason is null or failure_reason ~ '^[a-z0-9_]{1,64}$'),
  recall_media_deleted_at timestamptz,
  recall_delete_attempts integer not null default 0 check (recall_delete_attempts between 0 and 100000),
  recall_delete_error text check (recall_delete_error is null or recall_delete_error ~ '^[a-z0-9_.:-]{1,64}$'),
  created_at timestamptz not null default now(),
  -- Application code sets updated_at on every write (no trigger), as 0127 does.
  updated_at timestamptz not null default now(),
  fetched_at timestamptz,
  deleted_at timestamptz,
  constraint fk_r1_meet_video_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint fk_r1_meet_video_booking foreign key (booking_id)
    references screening_v2.r1_meet_bookings (id) on delete set null,
  constraint chk_r1_meet_video_key
    check (key is null or key = 'r1/' || round_id::text || '/' || session_id::text || '/meet-video.mp4'),
  constraint chk_r1_meet_video_ready
    check (status <> 'ready' or (bucket is not null and key is not null and bytes is not null
                                 and sha256 is not null and content_type is not null)),
  constraint chk_r1_meet_video_deleted check ((status = 'deleted') = (deleted_at is not null))
);

create index if not exists idx_r1_meet_videos_round
  on screening_v2.interview_round_meet_videos (round_id);
create index if not exists idx_r1_meet_videos_open
  on screening_v2.interview_round_meet_videos (updated_at)
  where status in ('awaiting', 'fetching');
create index if not exists idx_r1_meet_videos_recall_owed
  on screening_v2.interview_round_meet_videos (updated_at)
  where recall_media_deleted_at is null;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_video_recall_purge
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_meet_video_recall_purge (
  id uuid primary key default gen_random_uuid(),
  recall_bot_id uuid not null,
  reason text not null check (reason ~ '^[a-z0-9_]{1,32}$'),
  queued_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  last_error_code text check (last_error_code is null or last_error_code ~ '^[a-z0-9_.:-]{1,64}$'),
  done_at timestamptz
);
create index if not exists idx_r1_meet_video_recall_purge_open
  on screening_v2.r1_meet_video_recall_purge (queued_at)
  where done_at is null;

-- ---------------------------------------------------------------------------------------------
-- §3. Triggers
-- ---------------------------------------------------------------------------------------------
-- A Meet booking bound its attempt session while it holds a Recall bot: the video row, awaiting.
create or replace function screening_v2.open_r1_meet_video_row()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.session_id is not null and new.session_id is distinct from old.session_id
     and new.recall_bot_id is not null and new.round_id is not null then
    insert into screening_v2.interview_round_meet_videos (session_id, round_id, booking_id, recall_bot_id)
    select a.session_id, a.round_id, new.id, new.recall_bot_id
      from screening_v2.interview_round_attempts a
     where a.session_id = new.session_id and a.round_id = new.round_id
    on conflict (session_id) do nothing;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_open_r1_meet_video_row on screening_v2.r1_meet_bookings;
create trigger trg_open_r1_meet_video_row
  after update of session_id on screening_v2.r1_meet_bookings
  for each row execute function screening_v2.open_r1_meet_video_row();

-- The attempt's recording became the `deleted` tombstone (its prefix was purged): so did the video.
create or replace function screening_v2.erase_r1_meet_video_row()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.status = 'deleted' and old.status is distinct from 'deleted' then
    update screening_v2.interview_round_meet_videos
       set status = 'deleted', bucket = null, key = null, upload_id = null,
           deleted_at = coalesce(new.deleted_at, now()), updated_at = now()
     where session_id = new.session_id and status <> 'deleted';
  end if;
  return null;
end;
$$;

drop trigger if exists trg_erase_r1_meet_video_row on screening_v2.interview_round_recordings;
create trigger trg_erase_r1_meet_video_row
  after update of status on screening_v2.interview_round_recordings
  for each row execute function screening_v2.erase_r1_meet_video_row();

-- A row deleted (a candidate delete or DSAR cascades it) before its Recall media was deleted.
create or replace function screening_v2.purge_on_r1_meet_video_delete()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if old.recall_media_deleted_at is null then
    insert into screening_v2.r1_meet_video_recall_purge (recall_bot_id, reason)
    values (old.recall_bot_id, 'row_deleted');
  end if;
  return old;
end;
$$;

drop trigger if exists trg_purge_on_r1_meet_video_delete on screening_v2.interview_round_meet_videos;
create trigger trg_purge_on_r1_meet_video_delete
  before delete on screening_v2.interview_round_meet_videos
  for each row execute function screening_v2.purge_on_r1_meet_video_delete();

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.interview_round_meet_videos enable row level security;
alter table screening_v2.r1_meet_video_recall_purge enable row level security;
revoke all on screening_v2.interview_round_meet_videos from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_meet_video_recall_purge from public, anon, authenticated, service_role;
grant select, insert, update, delete on screening_v2.interview_round_meet_videos to service_role;
grant select, insert, update, delete on screening_v2.r1_meet_video_recall_purge to service_role;
revoke all on function screening_v2.open_r1_meet_video_row() from public, anon, authenticated, service_role;
revoke all on function screening_v2.erase_r1_meet_video_row() from public, anon, authenticated, service_role;
revoke all on function screening_v2.purge_on_r1_meet_video_delete() from public, anon, authenticated, service_role;

comment on table screening_v2.interview_round_meet_videos is
  '0155: the mixed Google Meet video of one Meet R1 attempt, copied from Recall into our R2 under the '
  'attempt''s recording prefix (r1/<round>/<session>/meet-video.mp4), then deleted at Recall. Every '
  'erase of the recording prefix removes it; the worker audio recording stays the scored source.';
comment on table screening_v2.r1_meet_video_recall_purge is
  '0155: Recall-side media deletes owed by a Meet video row that was deleted first.';

notify pgrst, 'reload schema';
