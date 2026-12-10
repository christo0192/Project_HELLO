-- 0174 (M044 S03, R1 Meet integrity watcher, slice 3; dark): what each Recall bot streams to the
-- integrity watcher, and its pre-wake.
--
-- WHY. With `R1_MEET_INTEGRITY` on for a booking and `R1_WATCH_URL` set, the API asks Recall to
-- stream the call to the watcher app (contracts 4.3): separate raw audio, the candidate's live H.264
-- when the booking's video source is `candidate`, and a second realtime endpoint (a websocket). If
-- Recall refuses that body, the API sends today's exact body instead (`<key>-base`), so a bot may or
-- may not stream. The review page and the pre-wake job must know which, truthfully. About four
-- minutes before a streaming bot joins, the API wakes the watcher's machines and waits for them to
-- answer ready (design 1.6, MUST 3); the review page shows whether that worked.
--
-- WHAT.
--   §1 r1_integrity_bots: one row per Recall bot created while integrity was asked for, keyed by
--      the bot id (unique at Recall), written by the API right after Recall made the bot and BEFORE
--      the bot is attached to its booking (a crash in between replays the same keyed create, which
--      answers the same bot, and the insert is idempotent). `watch_stream` = Recall accepted the
--      integrity fields for this bot; `watch_video` = the stream carries the candidate's live video.
--      A bot created with integrity off has no row (not said). It lives in its own table, not on
--      r1_meet_bookings, for the reason 0173 gives for its lease: a dark feature never writes, locks
--      or widens the booking row the call's own state machine compares and sets, and r1_meet_set_bot
--      stays exactly as 0172 left it. Cascades with the booking.
--   §2 the pre-wake columns of that row: none | running | ok | failed, a closed reason, the number
--      of runs, the machines asked and the machines that answered ready, and when. Changed only by
--      r1_integrity_prewake_mark (§3); once `ok` it never changes again (a recorded successful wake
--      is never overwritten by a later, failing re-check). Only a streaming bot has a pre-wake.
--   §3 r1_integrity_prewake_mark: the one writer of §2. Answers ok | kept | no_stream | not_found.
--   §4 the update rule: nothing else of a row ever changes (`r1_integrity_bot_immutable`).
--   §90 RLS on with no policy; anon, authenticated and PUBLIC closed; service_role gets SELECT and
--      INSERT of the four columns it writes only (a row always starts with no pre-wake; the pre-wake
--      goes through §3), never UPDATE, DELETE or TRUNCATE.
--
-- NO PERSONAL DATA. Ids, booleans, closed words, small counts and times. Nothing here names a
-- session, so the recording erase has nothing to remove; the row goes with its booking.
--
-- ADDITIVE ONLY. One new table, one function, one trigger. No existing table, row, function or
-- constraint changes. Forward-only and re-runnable: `if not exists`, `create or replace`, drop-if-
-- exists then create for the trigger.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1 and §2. r1_integrity_bots
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_bots (
  recall_bot_id uuid primary key,
  booking_id uuid not null references screening_v2.r1_meet_bookings (id) on delete cascade,
  watch_stream boolean not null,
  watch_video boolean not null,
  prewake text not null default 'none' check (prewake in ('none', 'running', 'ok', 'failed')),
  prewake_reason text check (prewake_reason is null
    or prewake_reason in ('ready', 'not_ready', 'partial', 'unreachable', 'not_configured')),
  prewake_runs integer not null default 0 check (prewake_runs between 0 and 100),
  prewake_machines integer check (prewake_machines is null or prewake_machines between 1 and 16),
  prewake_ready integer check (prewake_ready is null or prewake_ready between 0 and 16),
  prewake_at timestamptz,
  created_at timestamptz not null default now(),
  constraint chk_r1_integrity_bots_video check (watch_stream or not watch_video),
  constraint chk_r1_integrity_bots_prewake_stream check (watch_stream or prewake = 'none'),
  constraint chk_r1_integrity_bots_prewake_at check ((prewake = 'none') = (prewake_at is null)),
  constraint chk_r1_integrity_bots_ready check (
    prewake_ready is null or (prewake_machines is not null and prewake_ready <= prewake_machines)),
  -- A finished pre-wake says why; a running or absent one does not.
  constraint chk_r1_integrity_bots_reason check (
    (prewake in ('ok', 'failed')) = (prewake_reason is not null)
    and (prewake <> 'ok' or prewake_reason = 'ready')
    and (prewake <> 'failed' or prewake_reason <> 'ready'))
);

create index if not exists idx_r1_integrity_bots_booking on screening_v2.r1_integrity_bots (booking_id, created_at desc);

-- ---------------------------------------------------------------------------------------------
-- §3. r1_integrity_prewake_mark
-- ---------------------------------------------------------------------------------------------
-- p_status running: a pre-wake run starts (runs + 1, at most 100; the reason and counts are
-- cleared). ok / failed: the run's result, with its closed reason and machine counts. A row already
-- `ok` is kept as it is (`kept`). A bot that does not stream has no pre-wake (`no_stream`).
create or replace function screening_v2.r1_integrity_prewake_mark(
  p_recall_bot_id uuid,
  p_status text,
  p_reason text,
  p_machines integer,
  p_ready integer,
  p_now timestamptz
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.r1_integrity_bots%rowtype;
begin
  if p_recall_bot_id is null or p_now is null or p_status is null or p_status not in ('running', 'ok', 'failed') then
    raise exception 'r1_integrity_prewake_invalid' using errcode = 'P0001';
  end if;
  select * into v_row from screening_v2.r1_integrity_bots b where b.recall_bot_id = p_recall_bot_id for update;
  if not found then
    return 'not_found';
  end if;
  if not v_row.watch_stream then
    return 'no_stream';
  end if;
  if v_row.prewake = 'ok' then
    return 'kept';
  end if;
  perform set_config('screening_v2.r1_integrity_prewake_writer', 'on', true);
  if p_status = 'running' then
    update screening_v2.r1_integrity_bots
       set prewake = 'running', prewake_reason = null, prewake_machines = null, prewake_ready = null,
           prewake_runs = least(prewake_runs + 1, 100), prewake_at = p_now
     where recall_bot_id = p_recall_bot_id;
  else
    update screening_v2.r1_integrity_bots
       set prewake = p_status, prewake_reason = p_reason, prewake_machines = p_machines,
           prewake_ready = p_ready, prewake_at = p_now
     where recall_bot_id = p_recall_bot_id;
  end if;
  perform set_config('screening_v2.r1_integrity_prewake_writer', 'off', true);
  return 'ok';
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §4. The update rule
-- ---------------------------------------------------------------------------------------------
-- Only r1_integrity_prewake_mark changes a row, and only its pre-wake columns; `ok` is final.
create or replace function screening_v2.r1_integrity_bot_update_rule()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if coalesce(current_setting('screening_v2.r1_integrity_prewake_writer', true), 'off') <> 'on'
     or new.recall_bot_id is distinct from old.recall_bot_id
     or new.booking_id is distinct from old.booking_id
     or new.watch_stream is distinct from old.watch_stream
     or new.watch_video is distinct from old.watch_video
     or new.created_at is distinct from old.created_at
     or old.prewake = 'ok' then
    raise exception 'r1_integrity_bot_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_bots_update_rule on screening_v2.r1_integrity_bots;
create trigger trg_r1_integrity_bots_update_rule
  before update on screening_v2.r1_integrity_bots
  for each row execute function screening_v2.r1_integrity_bot_update_rule();

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_bots enable row level security;
revoke all on screening_v2.r1_integrity_bots from public, anon, authenticated, service_role;
-- INSERT names only the four columns the API writes: a row always starts with no pre-wake.
grant select on screening_v2.r1_integrity_bots to service_role;
grant insert (recall_bot_id, booking_id, watch_stream, watch_video) on screening_v2.r1_integrity_bots to service_role;

revoke all on function screening_v2.r1_integrity_bot_update_rule() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz)
  to service_role;

comment on table screening_v2.r1_integrity_bots is
  'M044 S03: per Recall bot created while integrity was asked for: whether it streams to the integrity '
  'watcher (and with live video), and its pre-wake (none, running, ok, failed). Changed only by '
  'r1_integrity_prewake_mark; ok is final. Cascades with the booking. No personal data.';
comment on function screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz) is
  'M044 S03: record a pre-wake run (running) or its result (ok or failed, with a closed reason and the '
  'machine counts) for a streaming bot. Answers ok | kept (already ok) | no_stream | not_found. '
  'Service-role only.';

notify pgrst, 'reload schema';
