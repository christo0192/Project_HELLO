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
 * 150 ms for 3 s, quality steps down ONE level and the averages start again, so each further step needs another 2 s over budget. It never steps back
 * up during the call: a box that was starved once is not trusted again, and a tile that flips
 * between looks would look broken. A single slow frame (a GC pause, the first draw) never counts.
 *
 * Levels: 0 full; 1 half the points; 2 no bloom; 3 the orb redrawn on every SECOND frame (7.5 a
 * second, still at full resolution; the points and the state word keep every frame) and the caption
 * words fade in without their blur (r1-meet-glow.css keys on `data-quality`); 4 a static orb
 * (nothing is drawn per frame; the state word and the caption still follow her).
 *
 * No level ever draws anything at reduced resolution (owner 2026-12-04: the tile "only ever drops
 * effects, never sharpness"): a starved box loses points, bloom, blur and frames, never pixels.
 */

export const R1_GLOW_FRAME_BUDGET_MS = 25;
/** The average interval between completed frames above which the page is starved (under ~7 fps). */
export const R1_GLOW_INTERVAL_BUDGET_MS = 150;
export const R1_GLOW_OVER_BUDGET_FOR_MS = 2000;
/** ...held this long. */
export const R1_GLOW_INTERVAL_OVER_FOR_MS = 3000;
export const R1_GLOW_MAX_LEVEL = 4;
const ALPHA = 0.2;

export interface R1GlowGovernor {
  level: number;
  average: number | null;
  interval: number | null;
  /** Since when the cost average has been over budget. */
  overSince: number | null;
  /** Since when the interval average has been over budget. */
  intervalOverSince: number | null;
}

export const R1_GLOW_GOVERNOR_START: Readonly<R1GlowGovernor> = Object.freeze({
  level: 0,
  average: null,
  interval: null,
  overSince: null,
  intervalOverSince: null,
});

const fold = (average: number | null, sample: number): number =>
  average === null ? sample : average + (sample - average) * ALPHA;

/**
 * Fold one frame: its script cost (ms), measured at `now` (ms), and the interval (ms) since the
 * previous completed frame (null for the first frame after a start or a step). Pure.
 */
export function stepR1GlowGovernor(
  previous: Readonly<R1GlowGovernor>,
  cost: number,
  now: number,
  interval: number | null = null,
): R1GlowGovernor {
  if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(now)) return { ...previous };
  const average = fold(previous.average, cost);
  const usable = interval !== null && Number.isFinite(interval) && interval >= 0;
  const intervalAverage = usable ? fold(previous.interval, interval) : previous.interval;
  const costOver = average > R1_GLOW_FRAME_BUDGET_MS;
  const intervalOver = intervalAverage !== null && intervalAverage > R1_GLOW_INTERVAL_BUDGET_MS;
  const overSince = costOver ? (previous.overSince ?? now) : null;
  const intervalOverSince = intervalOver ? (previous.intervalOverSince ?? now) : null;
  const step =
    (overSince !== null && now - overSince >= R1_GLOW_OVER_BUDGET_FOR_MS)
    || (intervalOverSince !== null && now - intervalOverSince >= R1_GLOW_INTERVAL_OVER_FOR_MS);
  if (step && previous.level < R1_GLOW_MAX_LEVEL) {
    return { level: previous.level + 1, average: null, interval: null, overSince: null, intervalOverSince: null };
  }
  return { level: previous.level, average, interval: intervalAverage, overSince, intervalOverSince };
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
