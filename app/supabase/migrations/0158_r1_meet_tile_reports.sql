-- 0158 (Meet tile health report; owner 2026-12-04: "Have the tile report its health to our logs
-- (quality level, any fallback to the old tile)"). On the first real Meet call the owner saw Lexy's
-- camera tile pixelated, and nothing came back from Recall's browser to say why. The bridge page now
-- sends a small health report of its own tile (POST /api/r1/meet/tile-report, authenticated by the
-- bridge ticket it already holds); the API keeps ONE row per Meet booking here, so after any call we
-- can read which tile ran, whether it fell back and why, the quality level it reached, what a frame
-- cost, whether the page was starved, which level source it used and what the browser looked like.
--
--   §1 screening_v2.r1_meet_tile_reports: one row per booking (primary key = foreign key to
--      r1_meet_bookings, ON DELETE CASCADE, so every existing erase of a booking or its candidate
--      removes it). Closed words and bounded integers only: no jsonb, no free text, no ids from the
--      page, nothing the candidate said.
--   §2 screening_v2.record_r1_meet_tile_report: the one write. Upserts by booking id: the `_last`
--      values are replaced, the `_max` values keep their maximum, the FIRST fallback is kept (a
--      fallback lasts for the rest of the call), `reports` counts up, and a report past the 40th is
--      ignored. Invoker rights, pinned search_path, service_role only.
--   §90 privileges: RLS on with no policy, closed to anon/authenticated/PUBLIC, service_role only.
--
-- Forward-only and re-runnable: `if not exists` table, `create or replace` function, re-stated
-- grants. No existing table, function, row or constraint changes.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_meet_tile_reports
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_meet_tile_reports (
  booking_id uuid primary key
    references screening_v2.r1_meet_bookings (id) on delete cascade,
  reports integer not null default 1 check (reports between 1 and 40),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  tile text not null check (tile in ('glow', 'classic')),
  fallback text check (fallback is null or fallback in (
    'chunk_load', 'canvas_unsupported', 'wasm_load', 'riv_load', 'riv_shape',
    'load_timeout', 'frame_error', 'frame_stall', 'render_error')),
  quality_last smallint check (quality_last is null or quality_last between 0 and 4),
  quality_max smallint check (quality_max is null or quality_max between 0 and 4),
  frame_ms_last integer check (frame_ms_last is null or frame_ms_last between 0 and 10000),
  frame_ms_max integer check (frame_ms_max is null or frame_ms_max between 0 and 10000),
  interval_ms_last integer check (interval_ms_last is null or interval_ms_last between 0 and 10000),
  interval_ms_max integer check (interval_ms_max is null or interval_ms_max between 0 and 10000),
  raf_ms_last integer check (raf_ms_last is null or raf_ms_last between 0 and 10000),
  fx_ms_last integer check (fx_ms_last is null or fx_ms_last between 0 and 10000),
  orb_ms_last integer check (orb_ms_last is null or orb_ms_last between 0 and 10000),
  levels text check (levels is null or levels in ('meter', 'reported')),
  meeting_levels text check (meeting_levels is null or meeting_levels in ('meter', 'reported')),
  viewport_w integer check (viewport_w is null or viewport_w between 0 and 10000),
  viewport_h integer check (viewport_h is null or viewport_h between 0 and 10000),
  dpr_x100 integer check (dpr_x100 is null or dpr_x100 between 0 and 1000),
  cores smallint check (cores is null or cores between 0 and 256),
  stage_last text not null check (stage_last in ('idle', 'connecting', 'live', 'ended', 'unavailable')),
  uptime_s_last integer check (uptime_s_last is null or uptime_s_last between 0 and 86400),
  constraint chk_r1_meet_tile_reports_order check (last_at >= first_at),
  constraint chk_r1_meet_tile_reports_quality check (quality_max is null or quality_last is null or quality_max >= quality_last)
);

-- ---------------------------------------------------------------------------------------------
-- §2. record_r1_meet_tile_report
-- ---------------------------------------------------------------------------------------------
-- One report of one booking's tile. Answers true when it was recorded, false when the booking
-- already holds 40 reports (or no longer exists: a booking erased mid-call records nothing). Every
-- value is checked by the table's CHECKs; a value outside them raises, and the API answers the page
-- 204 all the same (the report is best effort).
create or replace function screening_v2.record_r1_meet_tile_report(
  p_booking_id uuid,
  p_now timestamptz,
  p_tile text,
  p_fallback text,
  p_quality integer,
  p_frame_ms integer,
  p_interval_ms integer,
  p_raf_ms integer,
  p_fx_ms integer,
  p_orb_ms integer,
  p_levels text,
  p_meeting_levels text,
  p_viewport_w integer,
  p_viewport_h integer,
  p_dpr_x100 integer,
  p_cores integer,
  p_stage text,
  p_uptime_s integer
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_done integer;
begin
  if p_booking_id is null or p_now is null then
    return false;
  end if;
  if not exists (select 1 from screening_v2.r1_meet_bookings b where b.id = p_booking_id) then
    return false;
  end if;
  insert into screening_v2.r1_meet_tile_reports as r (
    booking_id, reports, first_at, last_at, tile, fallback,
    quality_last, quality_max, frame_ms_last, frame_ms_max, interval_ms_last, interval_ms_max,
    raf_ms_last, fx_ms_last, orb_ms_last, levels, meeting_levels,
    viewport_w, viewport_h, dpr_x100, cores, stage_last, uptime_s_last
  ) values (
    p_booking_id, 1, p_now, p_now, p_tile, p_fallback,
    p_quality, p_quality, p_frame_ms, p_frame_ms, p_interval_ms, p_interval_ms,
    p_raf_ms, p_fx_ms, p_orb_ms, p_levels, p_meeting_levels,
    p_viewport_w, p_viewport_h, p_dpr_x100, p_cores, p_stage, p_uptime_s
  )
  on conflict (booking_id) do update
     set reports = r.reports + 1,
         last_at = greatest(r.last_at, excluded.last_at),
         tile = excluded.tile,
         -- A fallback lasts for the rest of the call: the first one is kept.
         fallback = coalesce(r.fallback, excluded.fallback),
         quality_last = excluded.quality_last,
         quality_max = greatest(r.quality_max, excluded.quality_max),
         frame_ms_last = excluded.frame_ms_last,
         frame_ms_max = greatest(r.frame_ms_max, excluded.frame_ms_max),
         interval_ms_last = excluded.interval_ms_last,
         interval_ms_max = greatest(r.interval_ms_max, excluded.interval_ms_max),
         raf_ms_last = excluded.raf_ms_last,
         fx_ms_last = excluded.fx_ms_last,
         orb_ms_last = excluded.orb_ms_last,
         levels = excluded.levels,
         meeting_levels = excluded.meeting_levels,
         viewport_w = excluded.viewport_w,
         viewport_h = excluded.viewport_h,
         dpr_x100 = excluded.dpr_x100,
         cores = excluded.cores,
         stage_last = excluded.stage_last,
         uptime_s_last = excluded.uptime_s_last
   -- The cap: a booking past 40 reports is left as it is.
   where r.reports < 40;
  get diagnostics v_done = row_count;
  return v_done > 0;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_meet_tile_reports enable row level security;
revoke all on screening_v2.r1_meet_tile_reports from public, anon, authenticated, service_role;
grant select, insert, update, delete on screening_v2.r1_meet_tile_reports to service_role;
revoke all on function screening_v2.record_r1_meet_tile_report(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer
) from public, anon, authenticated;
grant execute on function screening_v2.record_r1_meet_tile_report(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer
) to service_role;

comment on table screening_v2.r1_meet_tile_reports is
  '0158: the health of the Meet bridge page''s camera tile for one Meet booking (which tile, any '
  'fallback, quality level, frame cost, viewport and cores), from the page''s own reports. Closed '
  'words and bounded numbers only; cascades with the booking.';
comment on function screening_v2.record_r1_meet_tile_report(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer
) is
  '0158: upsert one Meet tile health report by booking id (last values, maxima, first fallback, '
  'at most 40 reports per booking).';

notify pgrst, 'reload schema';
