-- 0160 (Meet tile health report: what the glow tile's governor did; owner 2026-12-07: "yes go ahead
-- with 1.", where 1 was "Fix the tile's judgement (free). Ignore the start-up burst, and let it climb
-- back up after the machine has been healthy for a while. Also record when and why each drop
-- happened, so the next call gives a clear answer").
--
-- The first real call with the 0158 report showed the glow tile at quality 4 (a still orb) from the
-- first report to the last, with stale costs and no way to tell when or why it fell. The tile's
-- governor now ignores the start-up and climbs back, and the page's report carries an optional
-- `governor` section: the number of drops and climbs, why the last drop happened (cost or
-- interval), when the first drop happened (seconds of page uptime and seconds since live), the
-- ceiling if one was set, the whole seconds at each level and the cost of one frame at each level
-- when it was last drawn there. This migration stores that section next to the 0158 values.
--
--   §1 screening_v2.r1_meet_tile_reports: fifteen NULLABLE gov_* columns, each closed by a CHECK
--      (bounded integers and one closed word), and one table CHECK that the section is whole and
--      consistent (all null, or every always-present field set; a drop has a reason and a time and
--      no drop has neither). Existing rows have no section (all null) and satisfy it.
--   §2 screening_v2.record_r1_meet_tile_report_v2: the write the API calls from now on: 0158's
--      record_r1_meet_tile_report, verbatim in its rules (last values, maxima, the first fallback,
--      at most 40 reports per booking, false for an unknown booking), plus the section. A report
--      WITH the section replaces the stored section; a report without it (a page cached from
--      before) leaves the stored section as it is. Invoker rights, pinned search_path,
--      service_role only.
--
-- Rollout: this runs before the API that calls v2. 0158's record_r1_meet_tile_report is NOT
-- changed or dropped: the API from before 0160 keeps calling it until the new API is deployed (and
-- a rollback of the API keeps working); its writes leave the gov_* columns null.
--
-- Forward-only and re-runnable: `add column if not exists`, the table CHECK added only when
-- missing, `create or replace` function, re-stated grants. No existing row, function or constraint
-- changes.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. The governor section on r1_meet_tile_reports
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_meet_tile_reports
  add column if not exists gov_drops smallint check (gov_drops is null or gov_drops between 0 and 100),
  add column if not exists gov_climbs smallint check (gov_climbs is null or gov_climbs between 0 and 100),
  add column if not exists gov_last_drop text check (gov_last_drop is null or gov_last_drop in ('cost', 'interval')),
  add column if not exists gov_ceiling smallint check (gov_ceiling is null or gov_ceiling between 1 and 4),
  add column if not exists gov_first_drop_s integer check (gov_first_drop_s is null or gov_first_drop_s between 0 and 86400),
  add column if not exists gov_first_drop_live_s integer check (gov_first_drop_live_s is null or gov_first_drop_live_s between 0 and 86400),
  add column if not exists gov_l0_s integer check (gov_l0_s is null or gov_l0_s between 0 and 86400),
  add column if not exists gov_l1_s integer check (gov_l1_s is null or gov_l1_s between 0 and 86400),
  add column if not exists gov_l2_s integer check (gov_l2_s is null or gov_l2_s between 0 and 86400),
  add column if not exists gov_l3_s integer check (gov_l3_s is null or gov_l3_s between 0 and 86400),
  add column if not exists gov_l4_s integer check (gov_l4_s is null or gov_l4_s between 0 and 86400),
  add column if not exists gov_l0_ms integer check (gov_l0_ms is null or gov_l0_ms between 0 and 10000),
  add column if not exists gov_l1_ms integer check (gov_l1_ms is null or gov_l1_ms between 0 and 10000),
  add column if not exists gov_l2_ms integer check (gov_l2_ms is null or gov_l2_ms between 0 and 10000),
  add column if not exists gov_l3_ms integer check (gov_l3_ms is null or gov_l3_ms between 0 and 10000);

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'screening_v2.r1_meet_tile_reports'::regclass
       and conname = 'chk_r1_meet_tile_reports_governor'
  ) then
    alter table screening_v2.r1_meet_tile_reports
      add constraint chk_r1_meet_tile_reports_governor check (
        (gov_drops is null and gov_climbs is null and gov_last_drop is null and gov_ceiling is null
         and gov_first_drop_s is null and gov_first_drop_live_s is null
         and gov_l0_s is null and gov_l1_s is null and gov_l2_s is null and gov_l3_s is null and gov_l4_s is null
         and gov_l0_ms is null and gov_l1_ms is null and gov_l2_ms is null and gov_l3_ms is null)
        or
        (gov_drops is not null and gov_climbs is not null
         and gov_l0_s is not null and gov_l1_s is not null and gov_l2_s is not null and gov_l3_s is not null
         and gov_l4_s is not null
         and (gov_drops = 0) = (gov_last_drop is null)
         and (gov_drops = 0) = (gov_first_drop_s is null)
         and (gov_drops = 0) = (gov_first_drop_live_s is null))
      );
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. record_r1_meet_tile_report_v2
-- ---------------------------------------------------------------------------------------------
-- One report of one booking's tile, with or without the governor section (p_gov_drops null = none).
-- Answers true when it was recorded, false when the booking already holds 40 reports (or no longer
-- exists). Every value is checked by the table's CHECKs; a value outside them raises, and the API
-- answers the page 204 all the same (the report is best effort).
create or replace function screening_v2.record_r1_meet_tile_report_v2(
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
  p_uptime_s integer,
  p_gov_drops integer,
  p_gov_climbs integer,
  p_gov_last_drop text,
  p_gov_ceiling integer,
  p_gov_first_drop_s integer,
  p_gov_first_drop_live_s integer,
  p_gov_l0_s integer,
  p_gov_l1_s integer,
  p_gov_l2_s integer,
  p_gov_l3_s integer,
  p_gov_l4_s integer,
  p_gov_l0_ms integer,
  p_gov_l1_ms integer,
  p_gov_l2_ms integer,
  p_gov_l3_ms integer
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
    viewport_w, viewport_h, dpr_x100, cores, stage_last, uptime_s_last,
    gov_drops, gov_climbs, gov_last_drop, gov_ceiling, gov_first_drop_s, gov_first_drop_live_s,
    gov_l0_s, gov_l1_s, gov_l2_s, gov_l3_s, gov_l4_s, gov_l0_ms, gov_l1_ms, gov_l2_ms, gov_l3_ms
  ) values (
    p_booking_id, 1, p_now, p_now, p_tile, p_fallback,
    p_quality, p_quality, p_frame_ms, p_frame_ms, p_interval_ms, p_interval_ms,
    p_raf_ms, p_fx_ms, p_orb_ms, p_levels, p_meeting_levels,
    p_viewport_w, p_viewport_h, p_dpr_x100, p_cores, p_stage, p_uptime_s,
    p_gov_drops, p_gov_climbs, p_gov_last_drop, p_gov_ceiling, p_gov_first_drop_s, p_gov_first_drop_live_s,
    p_gov_l0_s, p_gov_l1_s, p_gov_l2_s, p_gov_l3_s, p_gov_l4_s, p_gov_l0_ms, p_gov_l1_ms, p_gov_l2_ms, p_gov_l3_ms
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
         uptime_s_last = excluded.uptime_s_last,
         -- The governor section: a report with it replaces the stored one (the latest page load
         -- speaks); a report without it (a page cached from before 0160) leaves it as it is.
         gov_drops = case when excluded.gov_drops is null then r.gov_drops else excluded.gov_drops end,
         gov_climbs = case when excluded.gov_drops is null then r.gov_climbs else excluded.gov_climbs end,
         gov_last_drop = case when excluded.gov_drops is null then r.gov_last_drop else excluded.gov_last_drop end,
         gov_ceiling = case when excluded.gov_drops is null then r.gov_ceiling else excluded.gov_ceiling end,
         gov_first_drop_s = case when excluded.gov_drops is null then r.gov_first_drop_s else excluded.gov_first_drop_s end,
         gov_first_drop_live_s = case when excluded.gov_drops is null then r.gov_first_drop_live_s else excluded.gov_first_drop_live_s end,
         gov_l0_s = case when excluded.gov_drops is null then r.gov_l0_s else excluded.gov_l0_s end,
         gov_l1_s = case when excluded.gov_drops is null then r.gov_l1_s else excluded.gov_l1_s end,
         gov_l2_s = case when excluded.gov_drops is null then r.gov_l2_s else excluded.gov_l2_s end,
         gov_l3_s = case when excluded.gov_drops is null then r.gov_l3_s else excluded.gov_l3_s end,
         gov_l4_s = case when excluded.gov_drops is null then r.gov_l4_s else excluded.gov_l4_s end,
         gov_l0_ms = case when excluded.gov_drops is null then r.gov_l0_ms else excluded.gov_l0_ms end,
         gov_l1_ms = case when excluded.gov_drops is null then r.gov_l1_ms else excluded.gov_l1_ms end,
         gov_l2_ms = case when excluded.gov_drops is null then r.gov_l2_ms else excluded.gov_l2_ms end,
         gov_l3_ms = case when excluded.gov_drops is null then r.gov_l3_ms else excluded.gov_l3_ms end
   -- The cap: a booking past 40 reports is left as it is.
   where r.reports < 40;
  get diagnostics v_done = row_count;
  return v_done > 0;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
revoke all on function screening_v2.record_r1_meet_tile_report_v2(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer,
  integer, integer, text, integer, integer, integer, integer, integer, integer, integer, integer,
  integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function screening_v2.record_r1_meet_tile_report_v2(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer,
  integer, integer, text, integer, integer, integer, integer, integer, integer, integer, integer,
  integer, integer, integer, integer
) to service_role;

comment on column screening_v2.r1_meet_tile_reports.gov_drops is
  '0160: how many times the glow tile''s governor stepped quality down this page load (null: no governor section yet).';
comment on column screening_v2.r1_meet_tile_reports.gov_last_drop is
  '0160: why the last step down happened: cost (frame cost over 25 ms for 2 s) or interval (frames over 150 ms apart for 3 s).';
comment on column screening_v2.r1_meet_tile_reports.gov_ceiling is
  '0160: the best level the tile may still reach after a level failed twice soon after a climb (null: no ceiling).';
comment on column screening_v2.r1_meet_tile_reports.gov_first_drop_s is
  '0160: the first step down, in seconds of page uptime (gov_first_drop_live_s: seconds since live).';
comment on function screening_v2.record_r1_meet_tile_report_v2(
  uuid, timestamptz, text, text, integer, integer, integer, integer, integer, integer, text, text,
  integer, integer, integer, integer, text, integer,
  integer, integer, text, integer, integer, integer, integer, integer, integer, integer, integer,
  integer, integer, integer, integer
) is
  '0160: 0158''s upsert of one Meet tile health report by booking id (last values, maxima, first '
  'fallback, at most 40 reports per booking) plus the governor section (replaced when sent, kept '
  'when not).';

notify pgrst, 'reload schema';
