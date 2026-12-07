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
 * Since 2026-12-07 a glow tile's report may also carry `governor` (owner: "record when and why each
 * drop happened, so the next call gives a clear answer"): what the tile's frame-cost governor did
 * this page load (drops, climbs, the last drop's reason, the first drop's time, the ceiling, the
 * seconds and the frame cost at each level). It is OPTIONAL in the strict body so a page cached from
 * before 2026-12-07 is still accepted, and strict inside. Rollout: the web deploys before the API,
 * and an API from before 2026-12-07 answers a body with `governor` 400; the page then re-sends that
 * report without it and leaves it out for the rest of its page load (the web's
 * createR1MeetTileReportSender), so in that window only the governor section is lost.
 *
 * Since 2026-12-07 (owner: "Audio numbers: may I add measurements of broken or late audio to the
 * health report? yes do this") a report from a live page may also carry `audio`: how the
 * interviewer's voice arrived at the page (app/web/src/lib/r1/r1-meet-audio-health.ts): packets
 * received and lost, jitter, concealment for the whole call and its worst 10-second window, the
 * jitter buffer delay, playout glitches and main-thread long tasks when the browser has them.
 * Bounded integers only (percentages times 100). Optional and strict exactly like `governor`; an API
 * from before it answers 400 and the page re-sends without it (at most two re-sends per page load
 * for an API from before both sections).
 *
 * Kept here:
 *  - the closed vocabularies and the strict body schema (the web pins the same words);
 *  - `r1MeetTileReportWord`, the closed word the route logs as `error_type`;
 *  - `recordR1MeetTileReport`, the one write (`record_r1_meet_tile_report_v3`, migration 0161: the
 *    report as one JSON object; it records through 0160's `record_r1_meet_tile_report_v2` and then
 *    stores the audio section. 0158's and 0160's functions stay for an API from before during the
 *    rollout), which answers a closed result and never throws.
 *
 * The client is an argument (type-only import of `lib/supabase`), so loading this module reads no
 * environment and performs no I/O.
 */

import { z } from 'zod';
import type { supabase } from '../../supabase.js';
import { R1_MEET_TICKET_PATTERN } from './ticket.js';

type Db = typeof supabase;

/**
 * The 0161 function this module calls: `(p_booking_id, p_now, p_report jsonb)`, the report as the
 * body's own JSON (0160's write plus the audio columns). One JSON argument, so a later section is a
 * `create or replace` of the same function rather than a fourth signature.
 */
export const R1_MEET_TILE_REPORT_RPC = 'record_r1_meet_tile_report_v3' as const;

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

/** Why the governor last stepped quality down: the frame cost, or the interval between frames. */
export const R1_MEET_TILE_DROP_REASONS = Object.freeze(['cost', 'interval'] as const);

/** Most drops or climbs a report may carry (the tile allows at most 6 climbs a call, so far fewer drops). */
export const R1_MEET_TILE_GOVERNOR_COUNT_MAX = 100;

const seconds = int(0, 86_400);

/**
 * What the glow tile's governor did this page load (app/web/src/lib/r1/r1-meet-tile-report.ts,
 * `R1MeetTileGovernor`). Strict, and consistent: a drop has a reason and a first-drop time, no
 * drop has neither; the ceiling is 1 to 4 or null (none).
 */
export const r1MeetTileGovernorSchema = z
  .object({
    drops: int(0, R1_MEET_TILE_GOVERNOR_COUNT_MAX),
    climbs: int(0, R1_MEET_TILE_GOVERNOR_COUNT_MAX),
    last_drop: z.enum(R1_MEET_TILE_DROP_REASONS).nullable(),
    ceiling: int(1, 4).nullable(),
    first_drop_s: seconds.nullable(),
    first_drop_live_s: seconds.nullable(),
    l0_s: seconds,
    l1_s: seconds,
    l2_s: seconds,
    l3_s: seconds,
    l4_s: seconds,
    l0_ms: ms,
    l1_ms: ms,
    l2_ms: ms,
    l3_ms: ms,
  })
  .strict()
  .refine(
    (g) => {
      const dropped = g.drops > 0;
      return dropped === (g.last_drop !== null)
        && dropped === (g.first_drop_s !== null)
        && dropped === (g.first_drop_live_s !== null);
    },
    { message: 'a drop has a reason and a time; no drop has neither' },
  );

export type R1MeetTileGovernor = z.infer<typeof r1MeetTileGovernorSchema>;

/** Bounds of the audio section (the web's R1_MEET_AUDIO_BOUNDS and 0161's CHECKs say the same). */
export const R1_MEET_TILE_AUDIO_BOUNDS = Object.freeze({
  samples: 100_000,
  packets: 10_000_000,
  x100: 10_000,
  ms: 10_000,
  events: 1_000_000,
  seconds: 86_400,
  longTaskMs: 86_400_000,
});

const A = R1_MEET_TILE_AUDIO_BOUNDS;

/**
 * How the interviewer's voice arrived at the page (app/web/src/lib/r1/r1-meet-audio-health.ts,
 * `R1MeetTileAudio`). Strict; bounded integers only, percentages times 100; the three pairs (the
 * worst window and when, playout glitches, long tasks) are both null or both set.
 */
export const r1MeetTileAudioSchema = z
  .object({
    samples: int(0, A.samples),
    packets_received: int(0, A.packets),
    packets_lost: int(0, A.packets),
    loss_x100: int(0, A.x100),
    jitter_ms: int(0, A.ms),
    jitter_ms_max: int(0, A.ms),
    conceal_x100: int(0, A.x100),
    conceal_events: int(0, A.events),
    worst_x100: int(0, A.x100).nullable(),
    worst_at_live_s: int(0, A.seconds).nullable(),
    jb_ms: int(0, A.ms).nullable(),
    playout_synth_x100: int(0, A.x100).nullable(),
    playout_synth_events: int(0, A.events).nullable(),
    long_tasks: int(0, A.events).nullable(),
    long_task_ms: int(0, A.longTaskMs).nullable(),
  })
  .strict()
  .refine(
    (a) => (a.worst_x100 === null) === (a.worst_at_live_s === null)
      && (a.playout_synth_x100 === null) === (a.playout_synth_events === null)
      && (a.long_tasks === null) === (a.long_task_ms === null),
    { message: 'each pair is both null or both set' },
  );

export type R1MeetTileAudio = z.infer<typeof r1MeetTileAudioSchema>;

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
    // 2026-12-07: optional, so a page cached from before it is still accepted.
    governor: r1MeetTileGovernorSchema.optional(),
    // 2026-12-07 (0161): optional for the same reason; sent once the interview is live.
    audio: r1MeetTileAudioSchema.optional(),
  })
  .strict();

export type R1MeetTileReport = Omit<z.infer<typeof r1MeetTileReportSchema>, 'ticket'>;

/**
 * The closed word the route logs as `error_type`: `<tile>_fallback_<label>` when the glow tile fell
 * back, else `<tile>_q<level or x>_<levels or none>_<meeting levels or none>`, such as
 * `glow_q0_meter_meter` or `classic_fallback_frame_stall`. A report with the governor section
 * (2026-12-07) adds `_d<drops>_<last drop reason or none>`, such as `glow_q2_meter_meter_d3_cost`;
 * one without it (a page from before) logs the word exactly as before. A report with the audio
 * section (0161) adds `_a<loss bucket><concealment bucket>` (r1MeetTileAudioBucket), or `_axx` when
 * no reading of her audio came in, such as `glow_q2_meter_meter_d3_cost_a01`. At most 64 characters
 * (the longest is 53).
 */
export function r1MeetTileReportWord(report: R1MeetTileReport): string {
  const governor = report.governor ? `_d${report.governor.drops}_${report.governor.last_drop ?? 'none'}` : '';
  const audio = report.audio
    ? (report.audio.samples === 0
      ? '_axx'
      : `_a${r1MeetTileAudioBucket(report.audio.loss_x100)}${r1MeetTileAudioBucket(report.audio.conceal_x100)}`)
    : '';
  if (report.fallback !== null) return `${report.tile}_fallback_${report.fallback}${governor}${audio}`;
  const quality = report.quality === null ? 'x' : String(report.quality);
  return `${report.tile}_q${quality}_${report.levels ?? 'none'}_${report.meeting_levels ?? 'none'}${governor}${audio}`;
}

/**
 * One digit for a percentage times 100 in the logged word: 0 under 0.5 %, 1 under 2 %, 2 under 5 %,
 * 3 at 5 % or more. (Loss or concealment of a few percent is audible as crackle.)
 */
export function r1MeetTileAudioBucket(x100: number): 0 | 1 | 2 | 3 {
  if (x100 < 50) return 0;
  if (x100 < 200) return 1;
  if (x100 < 500) return 2;
  return 3;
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
    // The report exactly as the strict schema parsed it (no ticket): 0161 reads each key it knows,
    // a missing section reads as none (the stored one stays).
    const { data, error } = await db.rpc(R1_MEET_TILE_REPORT_RPC, {
      p_booking_id: bookingId,
      p_now: nowIso,
      p_report: report,
    });
    if (error) return 'error';
    if (data === true) return 'recorded';
    if (data === false) return 'capped';
    return 'error';
  } catch {
    return 'error';
  }
}
