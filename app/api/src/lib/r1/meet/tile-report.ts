/**
 * The Meet bridge page's tile health report (owner 2026-12-04: "Have the tile report its health to
 * our logs (quality level, any fallback to the old tile)"), for `POST /api/r1/meet/tile-report`.
 *
 * The page (app/web/src/lib/r1/r1-meet-tile-report.ts) sends, at most 30 times a page load, which
 * camera tile runs (glow or classic), whether the glow tile fell back and why, the governor's
 * quality level, what a frame costs, which level source the meters use, and the viewport, device
 * pixel ratio and core count. Every field is a closed word or a bounded integer: nothing the
 * candidate said, no id from the page, no free text. The ticket the page already holds is the only
 * secret, and it never reaches a log or the database.
 *
 * Kept here:
 *  - the closed vocabularies and the strict body schema (the web pins the same words);
 *  - `r1MeetTileReportWord`, the closed word the route logs as `error_type`;
 *  - `recordR1MeetTileReport`, the one write (`record_r1_meet_tile_report`, migration 0158), which
 *    answers a closed result and never throws.
 *
 * The client is an argument (type-only import of `lib/supabase`), so loading this module reads no
 * environment and performs no I/O.
 */

import { z } from 'zod';
import type { supabase } from '../../supabase.js';
import { R1_MEET_TICKET_PATTERN } from './ticket.js';

type Db = typeof supabase;

/** The 0158 function this module calls. */
export const R1_MEET_TILE_REPORT_RPC = 'record_r1_meet_tile_report' as const;

/** Which camera tile the page draws. */
export const R1_MEET_TILE_KINDS = Object.freeze(['glow', 'classic'] as const);

/** Why the glow tile gave up (app/web/src/components/r1-meet-glow/glow-fallback.ts, the same list). */
export const R1_MEET_TILE_FALLBACKS = Object.freeze([
  'chunk_load',
  'canvas_unsupported',
  'wasm_load',
  'riv_load',
  'riv_shape',
  'load_timeout',
  'frame_error',
  'frame_stall',
  'render_error',
] as const);

/** Where the glow tile's levels come from: its own Web Audio meter, or LiveKit's reported level. */
export const R1_MEET_TILE_LEVEL_SOURCES = Object.freeze(['meter', 'reported'] as const);

/** The bridge page's stage (app/web/src/components/candidate-r1/R1MeetTile.tsx `MeetStage`). */
export const R1_MEET_TILE_STAGES = Object.freeze(['idle', 'connecting', 'live', 'ended', 'unavailable'] as const);

/** Reports kept per booking; the page sends at most 30 per page load. */
export const R1_MEET_TILE_REPORTS_PER_BOOKING = 40;

/** How long after the ticket window closes a claimed ticket may still report (a call that runs long). */
export const R1_MEET_TILE_REPORT_GRACE_MS = 15 * 60_000;

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const ms = int(0, 10_000).nullable();
const levelSource = z.enum(R1_MEET_TILE_LEVEL_SOURCES).nullable();

/** The body: the ticket and the report, exactly; every key present (null where there is nothing). */
export const r1MeetTileReportSchema = z
  .object({
    ticket: z.string().regex(R1_MEET_TICKET_PATTERN),
    tile: z.enum(R1_MEET_TILE_KINDS),
    fallback: z.enum(R1_MEET_TILE_FALLBACKS).nullable(),
    quality: int(0, 4).nullable(),
    frame_ms: ms,
    interval_ms: ms,
    raf_ms: ms,
    fx_ms: ms,
    orb_ms: ms,
    levels: levelSource,
    meeting_levels: levelSource,
    viewport_w: int(0, 10_000),
    viewport_h: int(0, 10_000),
    dpr_x100: int(0, 1_000),
    cores: int(0, 256),
    stage: z.enum(R1_MEET_TILE_STAGES),
    uptime_s: int(0, 86_400),
    seq: int(1, 30),
  })
  .strict();

export type R1MeetTileReport = Omit<z.infer<typeof r1MeetTileReportSchema>, 'ticket'>;

/**
 * The closed word the route logs as `error_type`: `<tile>_fallback_<label>` when the glow tile fell
 * back, else `<tile>_q<level or x>_<levels or none>_<meeting levels or none>`, such as
 * `glow_q0_meter_meter` or `classic_fallback_frame_stall`.
 */
export function r1MeetTileReportWord(report: R1MeetTileReport): string {
  if (report.fallback !== null) return `${report.tile}_fallback_${report.fallback}`;
  const quality = report.quality === null ? 'x' : String(report.quality);
  return `${report.tile}_q${quality}_${report.levels ?? 'none'}_${report.meeting_levels ?? 'none'}`;
}

/** A report worth a warning: the tile fell back, or the governor reached level 3 or 4. */
export function r1MeetTileReportIsWarning(report: R1MeetTileReport): boolean {
  return report.fallback !== null || (report.quality !== null && report.quality >= 3);
}

export type R1MeetTileReportRecord = 'recorded' | 'capped' | 'error';

/**
 * Record one report for `bookingId` at `nowIso`. `capped` when the booking already holds 40 reports
 * (or no longer exists), `error` for a database error or a malformed answer. Never throws.
 */
export async function recordR1MeetTileReport(
  db: Db,
  bookingId: string,
  nowIso: string,
  report: R1MeetTileReport,
): Promise<R1MeetTileReportRecord> {
  try {
    const { data, error } = await db.rpc(R1_MEET_TILE_REPORT_RPC, {
      p_booking_id: bookingId,
      p_now: nowIso,
      p_tile: report.tile,
      p_fallback: report.fallback,
      p_quality: report.quality,
      p_frame_ms: report.frame_ms,
      p_interval_ms: report.interval_ms,
      p_raf_ms: report.raf_ms,
      p_fx_ms: report.fx_ms,
      p_orb_ms: report.orb_ms,
      p_levels: report.levels,
      p_meeting_levels: report.meeting_levels,
      p_viewport_w: report.viewport_w,
      p_viewport_h: report.viewport_h,
      p_dpr_x100: report.dpr_x100,
      p_cores: report.cores,
      p_stage: report.stage,
      p_uptime_s: report.uptime_s,
    });
    if (error) return 'error';
    if (data === true) return 'recorded';
    if (data === false) return 'capped';
    return 'error';
  } catch {
    return 'error';
  }
}
