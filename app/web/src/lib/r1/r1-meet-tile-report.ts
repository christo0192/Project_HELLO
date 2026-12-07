/**
 * The Meet bridge page's tile health report (owner 2026-12-04: "Have the tile report its health to
 * our logs (quality level, any fallback to the old tile)"). On the first real call the tile looked
 * pixelated in Meet and nothing came back from Recall's browser to say why; this is that something.
 *
 * What is sent: closed words and bounded integers only. Which tile runs (`glow` or `classic`), the
 * glow tile's fallback label (glow-fallback.ts) or null, the governor's quality level, the frame
 * costs the engine already publishes on the tile (`data-frame-ms`, `data-frame-interval-ms`,
 * `data-raf-ms`, `data-fx-ms`, `data-orb-ms`), its level sources (`data-levels`,
 * `data-meeting-levels`), the viewport, the device pixel ratio, the core count, the page's stage,
 * the seconds since the page loaded, and the report's number. Never anything the candidate or the
 * interviewer said, no id, no URL, no free text.
 *
 * Since 2026-12-07 (owner: "record when and why each drop happened, so the next call gives a clear
 * answer") a report of the glow tile also carries `governor`: what the frame-cost governor did
 * (glow-governor.ts, published by the engine as `data-gov-*`): drops and climbs, why the last drop
 * happened (`cost` or `interval`), the first drop in page seconds and in seconds since live, the
 * ceiling (or null), the whole seconds at each level and the cost of one frame at each level when
 * it was last drawn there. Closed words and bounded integers again. The classic tile has none, and
 * then the key is not sent at all.
 *
 * Since 2026-12-07 (owner: "Audio numbers: may I add measurements of broken or late audio to the
 * health report? yes do this") a report from a live page also carries `audio`: how the
 * interviewer's voice arrived at the page (lost packets, jitter, concealed samples, the worst
 * 10-second window, the jitter buffer delay, playout glitches and main-thread long tasks when the
 * browser has them; r1-meet-audio-health.ts). Bounded integers only. Before the interview is live
 * there is none, and then the key is not sent at all.
 *
 * Rollout (the web reaches Vercel minutes before the API reaches Fly): an API that predates a
 * section refuses a body with it (its schema is strict) with 400. So the page's sender
 * (`createR1MeetTileReportSender`) sends both sections until such a 400, then re-sends that same
 * report without the newest section it sent (`audio` first, then `governor`) and leaves that
 * section out for the rest of the page load. An API from before `audio` therefore costs one
 * re-send, one from before `governor` at most two, once per page load. The page reads nothing else
 * of an answer, and never retries anything else.
 *
 * When (`stepR1MeetTileReporter`, pure): once about 15 s after the interview is live; then on any
 * change of tile, fallback, quality or level source (at least 10 s after the previous report);
 * every 120 s while live; and once when the interview ends (if it was ever live). At most 30 reports
 * per page load. Nothing before the interview is live, nothing after the end report.
 *
 * How: `r1Api.meetTileReport` (r1-api.ts), fire and forget: never awaited by the tile, never
 * retried, every error swallowed. A failed or slow report changes nothing on the page.
 */

import type { R1GlowFailure } from '../../components/r1-meet-glow/glow-fallback';
import { closeR1MeetTileAudio, type R1MeetTileAudio } from './r1-meet-audio-health';

/** The first report, this long after the interview is live. */
export const R1_MEET_TILE_REPORT_FIRST_MS = 15_000;
/** A report at least this often while live. */
export const R1_MEET_TILE_REPORT_EVERY_MS = 120_000;
/** Never two reports closer than this (except the end report). */
export const R1_MEET_TILE_REPORT_MIN_GAP_MS = 10_000;
/** At most this many reports per page load (the API keeps at most 40 per booking). */
export const R1_MEET_TILE_REPORT_MAX = 30;
/** How often the page looks at the tile to decide (cheap: a few attribute reads). */
export const R1_MEET_TILE_REPORT_TICK_MS = 1_000;

export type R1MeetTileKind = 'glow' | 'classic';
export type R1MeetLevelSource = 'meter' | 'reported';
export type R1MeetTileStage = 'idle' | 'connecting' | 'live' | 'ended' | 'unavailable';

/** The glow tile's fallback labels, as the API accepts them (pinned equal to R1_GLOW_FAILURES). */
export const R1_MEET_TILE_FALLBACKS: readonly R1GlowFailure[] = Object.freeze([
  'chunk_load',
  'canvas_unsupported',
  'wasm_load',
  'riv_load',
  'riv_shape',
  'load_timeout',
  'frame_error',
  'frame_stall',
  'render_error',
]);

const STAGES: readonly string[] = ['idle', 'connecting', 'live', 'ended', 'unavailable'];
const LEVEL_SOURCES: readonly string[] = ['meter', 'reported'];

export type R1MeetTileDropReason = 'cost' | 'interval';

/** What the glow tile's governor did this page load (bounded integers and closed words). */
export interface R1MeetTileGovernor {
  drops: number;
  climbs: number;
  last_drop: R1MeetTileDropReason | null;
  /** The best level the tile may still reach, 1 to 4; null while there is no ceiling. */
  ceiling: number | null;
  first_drop_s: number | null;
  first_drop_live_s: number | null;
  l0_s: number;
  l1_s: number;
  l2_s: number;
  l3_s: number;
  l4_s: number;
  l0_ms: number | null;
  l1_ms: number | null;
  l2_ms: number | null;
  l3_ms: number | null;
}

/** The keys of `governor`, in the order the API documents them. */
export const R1_MEET_TILE_GOVERNOR_KEYS: readonly (keyof R1MeetTileGovernor)[] = Object.freeze([
  'drops',
  'climbs',
  'last_drop',
  'ceiling',
  'first_drop_s',
  'first_drop_live_s',
  'l0_s',
  'l1_s',
  'l2_s',
  'l3_s',
  'l4_s',
  'l0_ms',
  'l1_ms',
  'l2_ms',
  'l3_ms',
]);

/** Most drops or climbs a report can carry (the governor allows far fewer: at most 6 climbs). */
export const R1_MEET_TILE_GOVERNOR_COUNT_MAX = 100;

/** One look at the tile: everything a report carries but its number. */
export interface R1MeetTileSnapshot {
  tile: R1MeetTileKind;
  fallback: R1GlowFailure | null;
  quality: number | null;
  frame_ms: number | null;
  interval_ms: number | null;
  raf_ms: number | null;
  fx_ms: number | null;
  orb_ms: number | null;
  levels: R1MeetLevelSource | null;
  meeting_levels: R1MeetLevelSource | null;
  viewport_w: number;
  viewport_h: number;
  dpr_x100: number;
  cores: number;
  stage: R1MeetTileStage;
  uptime_s: number;
  /** What the governor did (glow tile only), or null. Sent as the optional body key `governor`. */
  governor: R1MeetTileGovernor | null;
  /** How her voice arrived (once live), or null. Sent as the optional body key `audio`. */
  audio: R1MeetTileAudio | null;
}

export interface R1MeetTileReport extends R1MeetTileSnapshot {
  seq: number;
}

/** The keys of a report every API takes, in the order it documents them (after `ticket`; `governor` and `audio` are extra). */
export const R1_MEET_TILE_REPORT_KEYS: readonly (keyof R1MeetTileReport)[] = Object.freeze([
  'tile',
  'fallback',
  'quality',
  'frame_ms',
  'interval_ms',
  'raf_ms',
  'fx_ms',
  'orb_ms',
  'levels',
  'meeting_levels',
  'viewport_w',
  'viewport_h',
  'dpr_x100',
  'cores',
  'stage',
  'uptime_s',
  'seq',
]);

const clampInt = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.round(value)));

/** An integer in [min, max] from any number, else `fallback` (NaN, infinite or not a number). */
function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? clampInt(value, min, max) : fallback;
}

/** A tile attribute (a decimal the engine wrote) as a bounded integer, or null when absent or junk. */
function attrMs(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,7}(?:\.\d+)?$/.test(value)) return null;
  return clampInt(Number(value), 0, 10_000);
}

function attrQuality(value: string | undefined): number | null {
  return value !== undefined && /^[0-4]$/.test(value) ? Number(value) : null;
}

function attrSource(value: string | undefined): R1MeetLevelSource | null {
  return value !== undefined && LEVEL_SOURCES.includes(value) ? (value as R1MeetLevelSource) : null;
}

/** A `data-gov-*` integer in [0, max], or null when absent or junk. */
function attrInt(value: string | undefined, max: number): number | null {
  if (value === undefined || !/^\d{1,7}$/.test(value)) return null;
  const n = Number(value);
  return n <= max ? n : null;
}

/**
 * The governor's `data-gov-*` attributes as a report section, or null when the tile publishes none
 * (or anything is out of shape: then nothing of it is sent, rather than half of it).
 */
export function readR1MeetTileGovernor(glow: Readonly<Record<string, string | undefined>> | null): R1MeetTileGovernor | null {
  if (!glow) return null;
  const drops = attrInt(glow.govDrops, R1_MEET_TILE_GOVERNOR_COUNT_MAX);
  const climbs = attrInt(glow.govClimbs, R1_MEET_TILE_GOVERNOR_COUNT_MAX);
  const seconds = [glow.govL0S, glow.govL1S, glow.govL2S, glow.govL3S, glow.govL4S].map((value) => attrInt(value, 86_400));
  if (drops === null || climbs === null || seconds.some((value) => value === null)) return null;
  const lastRaw = glow.govLastDrop;
  const last_drop = lastRaw === 'cost' || lastRaw === 'interval' ? lastRaw : null;
  const ceiling = glow.govCeiling === undefined ? null : attrInt(glow.govCeiling, 4);
  const first_drop_s = attrInt(glow.govFirstDropS, 86_400);
  const first_drop_live_s = attrInt(glow.govFirstDropLiveS, 86_400);
  // The shape the API checks: a drop has a reason and a time, no drop has neither.
  const dropped = drops > 0;
  if (
    (lastRaw !== undefined && last_drop === null)
    || (glow.govCeiling !== undefined && (ceiling === null || ceiling < 1))
    || dropped !== (last_drop !== null)
    || dropped !== (first_drop_s !== null)
    || dropped !== (first_drop_live_s !== null)
  ) {
    return null;
  }
  const cost = (value: string | undefined): number | null => (value === undefined ? null : attrMs(value));
  const [l0_s, l1_s, l2_s, l3_s, l4_s] = seconds as number[];
  return {
    drops,
    climbs,
    last_drop,
    ceiling,
    first_drop_s,
    first_drop_live_s,
    l0_s,
    l1_s,
    l2_s,
    l3_s,
    l4_s,
    l0_ms: cost(glow.govL0Ms),
    l1_ms: cost(glow.govL1Ms),
    l2_ms: cost(glow.govL2Ms),
    l3_ms: cost(glow.govL3Ms),
  };
}

export interface R1MeetTileSnapshotInput {
  tile: R1MeetTileKind;
  fallback: R1GlowFailure | null;
  stage: string;
  /** The glow tile's `data-*` attributes (`element.dataset`), or null when it is not on the page. */
  glow: Readonly<Record<string, string | undefined>> | null;
  viewportWidth: unknown;
  viewportHeight: unknown;
  devicePixelRatio: unknown;
  hardwareConcurrency: unknown;
  /** `performance.now()`, ms since the page loaded. */
  nowMs: number;
  /** The audio sampler's section (r1-meet-audio-health.ts), or null; checked again here. */
  audio?: unknown;
}

/** Everything a report carries, read from the page and closed or clamped here. Pure. */
export function readR1MeetTileSnapshot(input: R1MeetTileSnapshotInput): R1MeetTileSnapshot {
  const glow = input.tile === 'glow' ? input.glow : null;
  const fallback = input.fallback !== null && R1_MEET_TILE_FALLBACKS.includes(input.fallback) ? input.fallback : null;
  return {
    tile: input.tile === 'classic' ? 'classic' : 'glow',
    fallback,
    quality: attrQuality(glow?.quality),
    frame_ms: attrMs(glow?.frameMs),
    interval_ms: attrMs(glow?.frameIntervalMs),
    raf_ms: attrMs(glow?.rafMs),
    fx_ms: attrMs(glow?.fxMs),
    orb_ms: attrMs(glow?.orbMs),
    levels: attrSource(glow?.levels),
    meeting_levels: attrSource(glow?.meetingLevels),
    viewport_w: boundedInt(input.viewportWidth, 0, 10_000, 0),
    viewport_h: boundedInt(input.viewportHeight, 0, 10_000, 0),
    dpr_x100: boundedInt(typeof input.devicePixelRatio === 'number' ? input.devicePixelRatio * 100 : null, 0, 1_000, 0),
    cores: boundedInt(input.hardwareConcurrency, 0, 256, 0),
    stage: STAGES.includes(input.stage) ? (input.stage as R1MeetTileStage) : 'idle',
    uptime_s: boundedInt(Math.floor(input.nowMs / 1000), 0, 86_400, 0),
    governor: readR1MeetTileGovernor(glow),
    audio: closeR1MeetTileAudio(input.audio ?? null),
  };
}

/** What, once it changes, is worth a report of its own. */
type ChangeKey = Pick<R1MeetTileSnapshot, 'tile' | 'fallback' | 'quality' | 'levels' | 'meeting_levels'>;

export interface R1MeetTileReporter {
  /** Reports sent this page load. */
  sent: number;
  /** When the interview was first seen live (ms), or null. */
  liveAt: number | null;
  /** When the last report was sent (ms), or null. */
  lastAt: number | null;
  /** What the last report said about the things worth a report of their own. */
  last: ChangeKey | null;
  /** The end report is sent (or the interview ended without ever being live): nothing more. */
  done: boolean;
}

export const R1_MEET_TILE_REPORTER_START: Readonly<R1MeetTileReporter> = Object.freeze({
  sent: 0,
  liveAt: null,
  lastAt: null,
  last: null,
  done: false,
});

const changeKey = (snapshot: R1MeetTileSnapshot): ChangeKey => ({
  tile: snapshot.tile,
  fallback: snapshot.fallback,
  quality: snapshot.quality,
  levels: snapshot.levels,
  meeting_levels: snapshot.meeting_levels,
});

const sameKey = (a: ChangeKey, b: ChangeKey): boolean =>
  a.tile === b.tile
  && a.fallback === b.fallback
  && a.quality === b.quality
  && a.levels === b.levels
  && a.meeting_levels === b.meeting_levels;

/**
 * Decide, at `now` (ms), whether to send a report of `snapshot`. Pure: answers the next state and
 * the report to send, or null.
 */
export function stepR1MeetTileReporter(
  state: Readonly<R1MeetTileReporter>,
  snapshot: R1MeetTileSnapshot,
  now: number,
): { state: R1MeetTileReporter; send: R1MeetTileReport | null } {
  const unchanged = { state: { ...state }, send: null };
  if (state.done || state.sent >= R1_MEET_TILE_REPORT_MAX || !Number.isFinite(now)) return unchanged;
  const emit = (next: Partial<R1MeetTileReporter>) => {
    const sent = state.sent + 1;
    return {
      state: { ...state, ...next, sent, lastAt: now, last: changeKey(snapshot) },
      send: { ...snapshot, seq: sent },
    };
  };
  if (snapshot.stage === 'ended') {
    // The end report, if the interview was ever live; either way nothing follows.
    if (state.liveAt === null) return { state: { ...state, done: true }, send: null };
    return emit({ done: true });
  }
  if (snapshot.stage !== 'live') return unchanged;
  const liveAt = state.liveAt ?? now;
  if (state.lastAt === null || state.last === null) {
    if (now - liveAt < R1_MEET_TILE_REPORT_FIRST_MS) return { state: { ...state, liveAt }, send: null };
    return emit({ liveAt });
  }
  const sinceLast = now - state.lastAt;
  const changed = !sameKey(state.last, changeKey(snapshot));
  if ((changed && sinceLast >= R1_MEET_TILE_REPORT_MIN_GAP_MS) || sinceLast >= R1_MEET_TILE_REPORT_EVERY_MS) {
    return emit({ liveAt });
  }
  return { state: { ...state, liveAt }, send: null };
}

/** Which optional sections a post carries (each only when the report has it). */
export interface R1MeetTileReportSections {
  governor: boolean;
  audio: boolean;
}

/** Posts one report with the sections named; answers the HTTP status, or null when none came. */
export type R1MeetTileReportPost = (
  ticket: string,
  report: R1MeetTileReport,
  sections: R1MeetTileReportSections,
) => Promise<number | null>;

/** At most this many posts per report: the report, then one re-send per optional section. */
export const R1_MEET_TILE_REPORT_POSTS_MAX = 3;

/**
 * The page's report sender (one per page load). It sends every section the report has and the API
 * has not refused. A 400 to a body with a section means an API that predates it (its strict schema
 * has no such key): the newest section sent is dropped for the rest of the page load (`audio`, the
 * 2026-12-07 audio numbers, before `governor`, the 2026-12-07 governor section) and the same report
 * is re-sent. So the API live before `audio` gets the governor report after one 400, and an API
 * from before `governor` gets the plain report after at most two; each refusal is remembered, so it
 * happens at most once per section per page load. A 400 to a plain body, or any other answer, ends
 * it. Fire and forget: it never rejects or throws, and nothing else of an answer is read.
 */
export function createR1MeetTileReportSender(post: R1MeetTileReportPost) {
  const refused = { governor: false, audio: false };
  return async (ticket: string, report: R1MeetTileReport): Promise<void> => {
    try {
      for (let posts = 0; posts < R1_MEET_TILE_REPORT_POSTS_MAX; posts += 1) {
        const sections: R1MeetTileReportSections = {
          governor: !refused.governor && report.governor !== null,
          audio: !refused.audio && report.audio !== null,
        };
        const status = await post(ticket, report, sections);
        if (status !== 400) return;
        if (sections.audio) refused.audio = true;
        else if (sections.governor) refused.governor = true;
        else return;
      }
    } catch {
      // A report is never worth anything that could reach the call.
    }
  };
}
