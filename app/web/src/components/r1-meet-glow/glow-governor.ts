/**
 * The glow tile's frame-cost governor: the tile must never compete with the voice bridge for the
 * Recall bot's CPU (`web_4_core`: about 2.25 cores and no GPU, shared with Chrome's own page
 * capture and encode at 15 frames a second, and with WebRTC).
 *
 * Budget: 25 ms of main-thread work per frame. A frame comes every 66.7 ms at 15 fps, so 25 ms
 * leaves well over half of every frame interval to livekit-client, React, the garbage collector
 * and Chrome's own work on the page thread. Measured on a laptop with no GPU the full-quality frame
 * costs about 13-15 ms (see the runbook), so the budget bites on a box roughly half as fast.
 *
 * Script time is not everything: raster and compositing (the caption's blur, the scaled orb, the
 * software canvas flush) happen outside it. So the governor also watches the real INTERVAL between
 * completed frames, but only for a CLEARLY starved loop: the loop draws on the first
 * requestAnimationFrame callback at least ~65 ms after the last draw, so a browser that calls rAF
 * at 20 Hz gives exactly 100 ms and at 24 Hz 83 ms with nothing slow at all. Only an average over
 * 150 ms (under ~7 frames a second) held for 3 s counts. (`data-raf-ms` on the tile shows the raw
 * rAF cadence, so a slow machine can be told from a slow rAF.)
 *
 * Rule: exponential moving averages of the frame cost and of the frame interval (alpha 0.2, about
 * a third of a second at 15 fps). When the cost stays over 25 ms for 2 s, or the interval over
 * 150 ms for 3 s, quality steps down ONE level and the averages start again, so each further step
 * needs another 2 s over budget. A single slow frame (a GC pause, the first draw) never counts.
 *
 * Changed 2026-12-07 (owner approved: "yes go ahead with 1."). The first real call with the health
 * report fell four levels inside the first 44 s of the page (page load, the WASM and .riv, joining
 * the room, the first audio) and then showed a still orb for the whole interview on a machine that
 * looked healthy afterwards. Until then the governor never stepped back up ("a box that was starved
 * once is not trusted again"). Now:
 *
 *   A. Settling. No step down is decided from frames measured before the page has settled: the
 *      interview has been live for 20 s without a break AND 30 frames have completed since it went
 *      live. Until then the tile draws at full quality (level 0); the averages are kept for the
 *      health report but start afresh at the moment of settling. The stall watchdog and the classic
 *      tile fallback (glow-engine.ts, R1MeetGlowTile.tsx) are not the governor's and work as before.
 *   B. Climbing. Below level 0, a machine that has been CLEARLY healthy at the current level for
 *      30 s (cost average under 15 ms, 60% of the budget, AND interval average under 100 ms) steps
 *      UP one level, and the averages start again. Level 4 draws nothing per frame, so its cost is
 *      the loop's own (tiny): the tile leaves it on the interval alone, by climbing to 3 and being
 *      judged there by the same rules. A climb that steps back down within 60 s is a failed climb
 *      of that level: the next attempt at it waits at least 60 s after the failure (and the 30 s
 *      hold still applies), and after 2 failures the level below it is the ceiling for the rest of
 *      the call. That covers a machine that cannot draw at all: two short attempts at level 3,
 *      then the static orb for good. At most 6 climbs per call, so a machine at the margin (holds a
 *      level a little past the failure window, then fails it) cannot keep changing the look.
 *   C. Bookkeeping, for the health report: the number of drops and climbs, why the last drop
 *      happened (cost or interval), the first drop's time, the ceiling, the time spent at each
 *      level and the cost of one frame at each level when it was last drawn there.
 *
 * Levels: 0 full; 1 half the points; 2 no bloom; 3 the orb redrawn on every SECOND frame (7.5 a
 * second, still at full resolution; the points and the state word keep every frame) and the caption
 * words fade in without their blur (r1-meet-glow.css keys on `data-caption`, which the engine
 * changes only while no caption is on screen); 4 a static orb (nothing is drawn per frame; the
 * state word and the caption still follow her).
 *
 * No level ever draws anything at reduced resolution (owner 2026-12-04: the tile "only ever drops
 * effects, never sharpness"): a starved box loses points, bloom, blur and frames, never pixels.
 *
 * D. Tuning (2026-12-18, owner: "please also fix the bot voice that is breaking and not clear in gmeet
 *    as well"; audio RCA: the Recall `web_4_core` bot is short of CPU in every call and A holds full
 *    quality exactly while she speaks her opening). Two switches on the API (`R1_MEET_TILE_GOVERNOR`,
 *    `R1_MEET_TILE_MAX_QUALITY`) reach the page in its URL fragment as `R1GlowTuning`; both default
 *    to the behaviour above, unchanged:
 *    - mode `hold` (the default): exactly A to C.
 *    - mode `gentle`: the tile STARTS at level 3 (`R1_GLOW_GENTLE_START_LEVEL`) instead of 0, so the
 *      settling window of A holds level 3, not full quality. After settling the rules of A to C apply
 *      unchanged (a climb still needs 30 s of headroom, one level at a time), with one more: it never
 *      climbs on a frame where she is speaking (`R1GlowFrame.speaking`, the engine's own word
 *      "Speaking": her measured audio, or the 1.5 s bridge between her sentences); the climb waits
 *      for the first frame she is not.
 *    - `maxQuality` 1 to 4 (null = none): the best level the tile may reach, in either mode. It is
 *      the starting `ceiling` (C), so the tile starts there (or lower in quality, gentle) and never
 *      climbs above it; the health report's existing `ceiling` shows it.
 */

export const R1_GLOW_FRAME_BUDGET_MS = 25;
/** The average interval between completed frames above which the page is starved (under ~7 fps). */
export const R1_GLOW_INTERVAL_BUDGET_MS = 150;
/** The cost average over budget for this long steps quality down. */
export const R1_GLOW_OVER_BUDGET_FOR_MS = 2000;
/** The interval average over budget for this long steps quality down. */
export const R1_GLOW_INTERVAL_OVER_FOR_MS = 3000;
export const R1_GLOW_MAX_LEVEL = 4;
/** Settled: the interview has been live this long without a break... */
export const R1_GLOW_SETTLE_LIVE_MS = 20_000;
/** ...and this many frames have completed since it went live. */
export const R1_GLOW_SETTLE_FRAMES = 30;
/** Clearly healthy: the cost average under this (60% of the budget)... */
export const R1_GLOW_CLIMB_COST_MS = 15;
/** ...and the interval average under this... */
export const R1_GLOW_CLIMB_INTERVAL_MS = 100;
/** ...held this long at the current level climbs one level. */
export const R1_GLOW_CLIMB_HEALTHY_FOR_MS = 30_000;
/** A step down this soon after climbing to a level is a failed climb of that level. */
export const R1_GLOW_CLIMB_FAIL_WINDOW_MS = 60_000;
/** After a failed climb, the next attempt at that level waits at least this long after the failure. */
export const R1_GLOW_CLIMB_RETRY_WAIT_MS = 60_000;
/** After this many failed climbs of a level, the level below it is the ceiling for the rest of the call. */
export const R1_GLOW_CLIMB_MAX_FAILURES = 2;
/** At most this many climbs per call. */
export const R1_GLOW_MAX_CLIMBS = 6;
const ALPHA = 0.2;
const LEVELS = R1_GLOW_MAX_LEVEL + 1;

export type R1GlowDropReason = 'cost' | 'interval';

export interface R1GlowGovernor {
  level: number;
  average: number | null;
  interval: number | null;
  /** Since when the cost average has been over budget. */
  overSince: number | null;
  /** Since when the interval average has been over budget. */
  intervalOverSince: number | null;
  /** Since when the interview has been live without a break (null when it is not live). */
  liveSince: number | null;
  /** Frames completed since `liveSince`. */
  liveFrames: number;
  /** When the interview was first seen live. */
  firstLiveAt: number | null;
  /** When the page settled (A); null before. */
  settledAt: number | null;
  /** Since when both averages have had real headroom at the current level. */
  healthySince: number | null;
  /** When the tile climbed to the current level; null when it got there by a drop (or at the start). */
  climbedAt: number | null;
  /** Failed climbs per level. */
  failures: readonly number[];
  /** When each level's last failed climb ended (its step down). */
  failedAt: readonly (number | null)[];
  /** The best level the tile may still reach (0 until a level fails twice). */
  ceiling: number;
  drops: number;
  climbs: number;
  lastDrop: R1GlowDropReason | null;
  /** The first drop, in page time (ms since the page loaded: the frame clock). */
  firstDropAt: number | null;
  /** The first drop, in ms since the interview was first live. */
  firstDropLiveMs: number | null;
  /** The previous frame's time, for the time-at-level bookkeeping. */
  lastAt: number | null;
  /** Time spent at each level (ms). */
  levelMs: readonly number[];
  /** The cost average at each level when it was last drawn there; level 4 draws nothing (null). */
  levelCost: readonly (number | null)[];
}

export const R1_GLOW_GOVERNOR_START: Readonly<R1GlowGovernor> = Object.freeze({
  level: 0,
  average: null,
  interval: null,
  overSince: null,
  intervalOverSince: null,
  liveSince: null,
  liveFrames: 0,
  firstLiveAt: null,
  settledAt: null,
  healthySince: null,
  climbedAt: null,
  failures: Object.freeze(Array<number>(LEVELS).fill(0)),
  failedAt: Object.freeze(Array<number | null>(LEVELS).fill(null)),
  ceiling: 0,
  drops: 0,
  climbs: 0,
  lastDrop: null,
  firstDropAt: null,
  firstDropLiveMs: null,
  lastAt: null,
  levelMs: Object.freeze(Array<number>(LEVELS).fill(0)),
  levelCost: Object.freeze(Array<number | null>(LEVELS).fill(null)),
});

/** One completed frame. */
export interface R1GlowFrame {
  /** Its script cost (ms). */
  cost: number;
  /** When it completed (ms, the frame clock). */
  now: number;
  /** The interval (ms) since the previous completed frame; null for the first frame after a start or a step. */
  interval: number | null;
  /** Whether the interview is live (the tile's look is `live`). */
  live: boolean;
  /** Whether she is speaking in this frame (read only in `gentle` mode; absent = not speaking). */
  speaking?: boolean;
}

/** How the governor runs (D). */
export type R1GlowGovernorMode = 'hold' | 'gentle';

export interface R1GlowTuning {
  readonly mode: R1GlowGovernorMode;
  /** The best level the tile may reach, 1 to 4; null = no limit. */
  readonly maxQuality: number | null;
}

/** Today's governor: hold full quality while settling, no limit. */
export const R1_GLOW_TUNING_DEFAULT: Readonly<R1GlowTuning> = Object.freeze({ mode: 'hold', maxQuality: null });

/** Where `gentle` starts: the orb on every second frame, no bloom, half the points, no caption blur. */
export const R1_GLOW_GENTLE_START_LEVEL = 3;

/** The tuning's limit as a governor ceiling: 1 to 4, else 0 (none). */
function tuningCeiling(tuning: Readonly<R1GlowTuning> | null | undefined): number {
  const max = tuning?.maxQuality;
  return typeof max === 'number' && Number.isInteger(max) && max >= 1 && max <= R1_GLOW_MAX_LEVEL ? max : 0;
}

/**
 * The governor's first state for `tuning`. The default tuning (and anything malformed) answers
 * `R1_GLOW_GOVERNOR_START` itself; otherwise the start level is the gentle start or 0, lowered in
 * quality to the limit, and the limit is the ceiling.
 */
export function r1GlowGovernorStart(tuning: Readonly<R1GlowTuning> | null | undefined = R1_GLOW_TUNING_DEFAULT): Readonly<R1GlowGovernor> {
  const ceiling = tuningCeiling(tuning);
  const start = tuning?.mode === 'gentle' ? R1_GLOW_GENTLE_START_LEVEL : 0;
  const level = Math.max(start, ceiling);
  if (level === 0 && ceiling === 0) return R1_GLOW_GOVERNOR_START;
  return Object.freeze({ ...R1_GLOW_GOVERNOR_START, level, ceiling });
}

const fold = (average: number | null, sample: number): number =>
  average === null ? sample : average + (sample - average) * ALPHA;

const withAt = <T>(values: readonly T[], index: number, value: T): readonly T[] =>
  values.map((current, i) => (i === index ? value : current));

/** The averages and timers, fresh (after settling or any change of level). */
const FRESH = { average: null, interval: null, overSince: null, intervalOverSince: null, healthySince: null } as const;

/**
 * Fold one completed frame. Pure and deterministic: the same frames give the same state. `tuning`
 * changes only the climb (D: `gentle` never climbs while she speaks); where the tile starts is
 * `r1GlowGovernorStart`.
 */
export function stepR1GlowGovernor(
  previous: Readonly<R1GlowGovernor>,
  frame: R1GlowFrame,
  tuning: Readonly<R1GlowTuning> = R1_GLOW_TUNING_DEFAULT,
): R1GlowGovernor {
  const { cost, now, interval, live } = frame;
  if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(now)) return { ...previous };
  const level = previous.level;

  // C. Time at the level the previous frame was drawn at.
  const spent = previous.lastAt === null ? 0 : Math.max(0, now - previous.lastAt);
  const levelMs = spent > 0 ? withAt(previous.levelMs, level, previous.levelMs[level] + spent) : previous.levelMs;

  // A. The live run that settles the page.
  const liveSince = live ? (previous.liveSince ?? now) : null;
  const liveFrames = live ? (previous.liveSince === null ? 1 : previous.liveFrames + 1) : 0;
  const firstLiveAt = previous.firstLiveAt ?? (live ? now : null);

  const average = fold(previous.average, cost);
  const usable = interval !== null && Number.isFinite(interval) && interval >= 0;
  const intervalAverage = usable ? fold(previous.interval, interval) : previous.interval;
  // Level 4 draws nothing per frame: its cost is the loop's own, never a level's cost.
  const levelCost = level < R1_GLOW_MAX_LEVEL ? withAt(previous.levelCost, level, average) : previous.levelCost;
  const base = { ...previous, liveSince, liveFrames, firstLiveAt, lastAt: now, levelMs, levelCost };

  if (previous.settledAt === null) {
    const settles = liveSince !== null && now - liveSince >= R1_GLOW_SETTLE_LIVE_MS && liveFrames >= R1_GLOW_SETTLE_FRAMES;
    // The averages start afresh at the moment of settling: nothing from the start-up counts.
    if (settles) return { ...base, ...FRESH, settledAt: now };
    return { ...base, average, interval: intervalAverage, overSince: null, intervalOverSince: null, healthySince: null };
  }

  // Down.
  const costOver = average > R1_GLOW_FRAME_BUDGET_MS;
  const intervalOver = intervalAverage !== null && intervalAverage > R1_GLOW_INTERVAL_BUDGET_MS;
  const overSince = costOver ? (previous.overSince ?? now) : null;
  const intervalOverSince = intervalOver ? (previous.intervalOverSince ?? now) : null;
  const costStep = overSince !== null && now - overSince >= R1_GLOW_OVER_BUDGET_FOR_MS;
  const intervalStep = intervalOverSince !== null && now - intervalOverSince >= R1_GLOW_INTERVAL_OVER_FOR_MS;
  if ((costStep || intervalStep) && level < R1_GLOW_MAX_LEVEL) {
    const failed = previous.climbedAt !== null && now - previous.climbedAt <= R1_GLOW_CLIMB_FAIL_WINDOW_MS;
    const failures = failed ? withAt(previous.failures, level, previous.failures[level] + 1) : previous.failures;
    const failedAt = failed ? withAt(previous.failedAt, level, now) : previous.failedAt;
    const ceiling = failures[level] >= R1_GLOW_CLIMB_MAX_FAILURES ? Math.max(previous.ceiling, level + 1) : previous.ceiling;
    const first = previous.firstDropAt === null;
    return {
      ...base,
      ...FRESH,
      level: level + 1,
      climbedAt: null,
      failures,
      failedAt,
      ceiling,
      drops: previous.drops + 1,
      lastDrop: costStep ? 'cost' : 'interval',
      firstDropAt: first ? now : previous.firstDropAt,
      firstDropLiveMs: first && firstLiveAt !== null ? now - firstLiveAt : previous.firstDropLiveMs,
    };
  }

  // Up.
  const healthy = average < R1_GLOW_CLIMB_COST_MS && intervalAverage !== null && intervalAverage < R1_GLOW_CLIMB_INTERVAL_MS;
  const healthySince = healthy ? (previous.healthySince ?? now) : null;
  const target = level - 1;
  const lastFailure = target >= 0 ? previous.failedAt[target] : null;
  // D. Gentle never climbs on a frame where she is speaking (hold ignores the word).
  const quiet = tuning?.mode !== 'gentle' || frame.speaking !== true;
  const climb =
    quiet
    && level > previous.ceiling
    && previous.climbs < R1_GLOW_MAX_CLIMBS
    && healthySince !== null
    && now - healthySince >= R1_GLOW_CLIMB_HEALTHY_FOR_MS
    && (lastFailure === null || now - lastFailure >= R1_GLOW_CLIMB_RETRY_WAIT_MS);
  if (climb) {
    return { ...base, ...FRESH, level: target, climbedAt: now, climbs: previous.climbs + 1 };
  }
  return { ...base, average, interval: intervalAverage, overSince, intervalOverSince, healthySince };
}

/** What each level draws. */
export interface R1GlowQuality {
  points: number;
  bloom: boolean;
  /**
   * The orb is advanced and redrawn on every `orbEvery`-th frame (1 = every frame, 2 = every second
   * frame); always at full resolution. Its breathing scale moves with it.
   */
  orbEvery: number;
  /** Draw per frame at all (false = the static orb). */
  animate: boolean;
}

export function r1GlowQuality(level: number): R1GlowQuality {
  switch (Math.max(0, Math.min(R1_GLOW_MAX_LEVEL, Math.floor(level)))) {
    case 0:
      return { points: 900, bloom: true, orbEvery: 1, animate: true };
    case 1:
      return { points: 450, bloom: true, orbEvery: 1, animate: true };
    case 2:
      return { points: 450, bloom: false, orbEvery: 1, animate: true };
    case 3:
      return { points: 450, bloom: false, orbEvery: 2, animate: true };
    default:
      return { points: 450, bloom: false, orbEvery: 2, animate: false };
  }
}
