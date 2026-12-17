/**
 * The governor's tuning (glow-governor.ts D, 2026-12-18): `R1_MEET_TILE_GOVERNOR` (hold | gentle) and
 * `R1_MEET_TILE_MAX_QUALITY` (1..4), sent by the API in the page URL. The default must be today's
 * governor exactly; gentle starts at level 3, holds it while settling, climbs one level per 30 s of
 * headroom and never on a frame where she speaks; the limit is the starting ceiling in either mode.
 */
import { describe, expect, it } from 'vitest';
import {
  r1GlowGovernorStart,
  R1_GLOW_CLIMB_HEALTHY_FOR_MS,
  R1_GLOW_GENTLE_START_LEVEL,
  R1_GLOW_GOVERNOR_START,
  R1_GLOW_MAX_LEVEL,
  R1_GLOW_SETTLE_LIVE_MS,
  R1_GLOW_TUNING_DEFAULT,
  stepR1GlowGovernor,
  type R1GlowFrame,
  type R1GlowGovernor,
  type R1GlowTuning,
} from './glow-governor';

const FRAME = 1000 / 15;

/** A deterministic pseudo-random sequence (no Math.random: the run must be repeatable). */
function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A long, varied call: start-up bursts, a live break, slow stretches, healthy stretches, her voice on and off. */
function script(seed: number, count = 15 * 60 * 8): R1GlowFrame[] {
  const random = lcg(seed);
  const frames: R1GlowFrame[] = [];
  let now = 0;
  for (let i = 0; i < count; i += 1) {
    const minute = Math.floor(i / (15 * 60));
    const slow = minute % 3 === 1;
    const interval = slow && random() < 0.3 ? 160 + random() * 80 : FRAME + random() * 10;
    now += interval;
    const cost = slow ? 20 + random() * 50 : random() < 0.001 ? 80 : 2 + random() * 10;
    const live = !(i > 15 * 30 && i < 15 * 33) && i > 15 * 5;
    frames.push({ cost, now, interval: i === 0 ? null : interval, live, speaking: random() < 0.5 });
  }
  return frames;
}

function runAll(start: Readonly<R1GlowGovernor>, frames: readonly R1GlowFrame[], tuning?: Readonly<R1GlowTuning>): R1GlowGovernor[] {
  const states: R1GlowGovernor[] = [];
  let state = start as R1GlowGovernor;
  for (const frame of frames) {
    state = tuning === undefined ? stepR1GlowGovernor(state, frame) : stepR1GlowGovernor(state, frame, tuning);
    states.push(state);
  }
  return states;
}

/** Frames for `ms` at 15 fps from `t0`, each costing `cost`, live, speaking as `speaking(now)` says. */
function frames(t0: number, ms: number, cost: number, speaking: (now: number) => boolean = () => false): R1GlowFrame[] {
  const out: R1GlowFrame[] = [];
  for (let now = t0 + FRAME; now <= t0 + ms + 1e-6; now += FRAME) {
    out.push({ cost, now, interval: FRAME, live: true, speaking: speaking(now) });
  }
  return out;
}

const last = <T>(values: readonly T[]): T => values[values.length - 1]!;

describe('the default is today\'s governor, exactly', () => {
  it('the default start IS the old start, for the default, null, undefined and any malformed tuning', () => {
    expect(r1GlowGovernorStart()).toBe(R1_GLOW_GOVERNOR_START);
    expect(r1GlowGovernorStart(R1_GLOW_TUNING_DEFAULT)).toBe(R1_GLOW_GOVERNOR_START);
    expect(r1GlowGovernorStart(null)).toBe(R1_GLOW_GOVERNOR_START);
    expect(r1GlowGovernorStart(undefined)).toBe(R1_GLOW_GOVERNOR_START);
    for (const maxQuality of [0, 5, -1, 2.5, Number.NaN, '3' as unknown as number]) {
      expect(r1GlowGovernorStart({ mode: 'hold', maxQuality })).toBe(R1_GLOW_GOVERNOR_START);
    }
    expect(r1GlowGovernorStart({ mode: 'sideways' as never, maxQuality: null })).toBe(R1_GLOW_GOVERNOR_START);
    expect(R1_GLOW_TUNING_DEFAULT).toEqual({ mode: 'hold', maxQuality: null });
    expect(Object.isFrozen(R1_GLOW_TUNING_DEFAULT)).toBe(true);
  });

  it('a long varied call gives the same state on every frame with no tuning, the default tuning and hold: her voice is ignored', () => {
    for (const seed of [1, 7, 2026]) {
      const call = script(seed);
      const before = runAll(R1_GLOW_GOVERNOR_START, call.map(({ speaking: _speaking, ...frame }) => frame));
      expect(runAll(R1_GLOW_GOVERNOR_START, call)).toEqual(before);
      expect(runAll(R1_GLOW_GOVERNOR_START, call, R1_GLOW_TUNING_DEFAULT)).toEqual(before);
      expect(runAll(r1GlowGovernorStart({ mode: 'hold', maxQuality: null }), call, { mode: 'hold', maxQuality: null })).toEqual(before);
      // The run is not trivial: it drops and climbs.
      expect(last(before).drops).toBeGreaterThan(0);
      expect(last(before).climbs).toBeGreaterThan(0);
    }
  });
});

describe('gentle', () => {
  const GENTLE: R1GlowTuning = { mode: 'gentle', maxQuality: null };

  it('starts at level 3 with no ceiling', () => {
    const start = r1GlowGovernorStart(GENTLE);
    expect(R1_GLOW_GENTLE_START_LEVEL).toBe(3);
    expect(start).toEqual({ ...R1_GLOW_GOVERNOR_START, level: 3 });
    expect(Object.isFrozen(start)).toBe(true);
  });

  it('holds level 3 (never full quality) while settling, whatever the cost, then climbs one level per 30 s of headroom', () => {
    let state = r1GlowGovernorStart(GENTLE) as R1GlowGovernor;
    const levels: number[] = [];
    const step = (list: R1GlowFrame[]) => {
      for (const frame of list) {
        state = stepR1GlowGovernor(state, frame, GENTLE);
        levels.push(state.level);
      }
    };
    // The settling window: 20 s live, cheap or dear, never leaves 3.
    step(frames(0, R1_GLOW_SETTLE_LIVE_MS / 2, 60));
    step(frames(R1_GLOW_SETTLE_LIVE_MS / 2, R1_GLOW_SETTLE_LIVE_MS / 2 + 500, 2));
    expect(state.settledAt).not.toBeNull();
    expect(new Set(levels)).toEqual(new Set([3]));
    // After settling: 30 s healthy climbs to 2, another 30 s to 1, another to 0.
    const settledAt = state.settledAt!;
    step(frames(settledAt, R1_GLOW_CLIMB_HEALTHY_FOR_MS - 1000, 2));
    expect(state.level).toBe(3);
    step(frames(settledAt + R1_GLOW_CLIMB_HEALTHY_FOR_MS - 1000, 2000, 2));
    expect(state.level).toBe(2);
    expect(state.climbs).toBe(1);
    step(frames(settledAt + R1_GLOW_CLIMB_HEALTHY_FOR_MS + 1000, 2 * R1_GLOW_CLIMB_HEALTHY_FOR_MS + 2000, 2));
    expect(state.level).toBe(0);
    expect(state.climbs).toBe(3);
    // Never two levels in one step.
    for (let i = 1; i < levels.length; i += 1) expect(Math.abs(levels[i]! - levels[i - 1]!)).toBeLessThanOrEqual(1);
  });

  it('never climbs on a frame where she speaks: the climb waits for the first quiet frame', () => {
    let state = r1GlowGovernorStart(GENTLE) as R1GlowGovernor;
    for (const frame of frames(0, R1_GLOW_SETTLE_LIVE_MS + 500, 2)) state = stepR1GlowGovernor(state, frame, GENTLE);
    const t = state.lastAt!;
    // Healthy for 90 s, all of it while she speaks: no climb at all.
    for (const frame of frames(t, 90_000, 2, () => true)) {
      state = stepR1GlowGovernor(state, frame, GENTLE);
      expect(state.level).toBe(3);
    }
    // Her first quiet frame: one level up, and only one.
    const quiet = { cost: 2, now: t + 90_000 + FRAME, interval: FRAME, live: true, speaking: false };
    state = stepR1GlowGovernor(state, quiet, GENTLE);
    expect(state.level).toBe(2);
    expect(state.climbs).toBe(1);
  });

  it('speaking does not reset the healthy time: she pauses after 30 s of headroom and it climbs at once', () => {
    let state = r1GlowGovernorStart(GENTLE) as R1GlowGovernor;
    for (const frame of frames(0, R1_GLOW_SETTLE_LIVE_MS + 500, 2)) state = stepR1GlowGovernor(state, frame, GENTLE);
    const t = state.lastAt!;
    // Speaking in alternate 2-second turns: the climb lands in a pause, never in a turn.
    const turns = (now: number) => Math.floor((now - t) / 2000) % 2 === 0;
    const run = frames(t, R1_GLOW_CLIMB_HEALTHY_FOR_MS + 4000, 2, turns);
    let climbedOn: R1GlowFrame | null = null;
    for (const frame of run) {
      const before = state.level;
      state = stepR1GlowGovernor(state, frame, GENTLE);
      if (state.level < before && climbedOn === null) climbedOn = frame;
    }
    expect(climbedOn).not.toBeNull();
    expect(climbedOn!.speaking).toBe(false);
    expect(climbedOn!.now - t).toBeGreaterThanOrEqual(R1_GLOW_CLIMB_HEALTHY_FOR_MS);
  });

  it('a starved box after settling steps down to the static orb by the usual rule (2 s over budget)', () => {
    let state = r1GlowGovernorStart(GENTLE) as R1GlowGovernor;
    for (const frame of frames(0, R1_GLOW_SETTLE_LIVE_MS + 500, 2)) state = stepR1GlowGovernor(state, frame, GENTLE);
    for (const frame of frames(state.lastAt!, 4000, 60)) state = stepR1GlowGovernor(state, frame, GENTLE);
    expect(state.level).toBe(R1_GLOW_MAX_LEVEL);
    expect(state.drops).toBe(1);
    expect(state.lastDrop).toBe('cost');
  });

  it('nothing is judged before live: the page loading at level 3 stays there', () => {
    let state = r1GlowGovernorStart(GENTLE) as R1GlowGovernor;
    for (let now = FRAME; now < 60_000; now += FRAME) {
      state = stepR1GlowGovernor(state, { cost: 2, now, interval: FRAME, live: false }, GENTLE);
    }
    expect(state.level).toBe(3);
    expect(state.levelMs[3]).toBeGreaterThan(59_000);
    expect(state.levelMs[0]).toBe(0);
  });
});

describe('the quality limit (R1_MEET_TILE_MAX_QUALITY)', () => {
  it.each([
    [{ mode: 'hold', maxQuality: 1 }, 1, 1],
    [{ mode: 'hold', maxQuality: 2 }, 2, 2],
    [{ mode: 'hold', maxQuality: 4 }, 4, 4],
    [{ mode: 'gentle', maxQuality: 1 }, 3, 1],
    [{ mode: 'gentle', maxQuality: 3 }, 3, 3],
    [{ mode: 'gentle', maxQuality: 4 }, 4, 4],
  ] as const)('%j starts at level %s with ceiling %s', (tuning, level, ceiling) => {
    expect(r1GlowGovernorStart(tuning)).toEqual({ ...R1_GLOW_GOVERNOR_START, level, ceiling });
  });

  it.each([1, 2, 3, 4])('never draws above level %s, in either mode, however healthy the box', (max) => {
    for (const mode of ['hold', 'gentle'] as const) {
      const tuning: R1GlowTuning = { mode, maxQuality: max };
      const states = runAll(r1GlowGovernorStart(tuning), frames(0, 600_000, 1), tuning);
      expect(Math.min(...states.map((s) => s.level))).toBe(max);
      expect(last(states).ceiling).toBe(max);
    }
  });

  it('a limited tile still steps down when starved, and climbs back only to the limit', () => {
    const tuning: R1GlowTuning = { mode: 'hold', maxQuality: 2 };
    let state = r1GlowGovernorStart(tuning) as R1GlowGovernor;
    for (const frame of frames(0, R1_GLOW_SETTLE_LIVE_MS + 500, 2)) state = stepR1GlowGovernor(state, frame, tuning);
    expect(state.level).toBe(2);
    for (const frame of frames(state.lastAt!, 4000, 60)) state = stepR1GlowGovernor(state, frame, tuning);
    expect(state.level).toBe(3);
    for (const frame of frames(state.lastAt!, 300_000, 1)) state = stepR1GlowGovernor(state, frame, tuning);
    expect(state.level).toBe(2);
  });
});
