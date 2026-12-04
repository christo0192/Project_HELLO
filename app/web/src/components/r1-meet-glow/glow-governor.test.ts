import { describe, expect, it } from 'vitest';
import {
  r1GlowQuality,
  R1_GLOW_FRAME_BUDGET_MS,
  R1_GLOW_INTERVAL_BUDGET_MS,
  R1_GLOW_INTERVAL_OVER_FOR_MS,
  R1_GLOW_GOVERNOR_START,
  R1_GLOW_MAX_LEVEL,
  R1_GLOW_OVER_BUDGET_FOR_MS,
  stepR1GlowGovernor,
  type R1GlowGovernor,
} from './glow-governor';

const FRAME = 1000 / 15;

function feed(costs: number[], start: R1GlowGovernor = R1_GLOW_GOVERNOR_START, t0 = 0) {
  let state = start;
  const levels: number[] = [];
  costs.forEach((cost, index) => {
    state = stepR1GlowGovernor(state, cost, t0 + index * FRAME);
    levels.push(state.level);
  });
  return { state, levels };
}

describe('the frame-cost governor', () => {
  it('pins the budget: 25 ms for 2 s, four steps', () => {
    expect(R1_GLOW_FRAME_BUDGET_MS).toBe(25);
    expect(R1_GLOW_OVER_BUDGET_FOR_MS).toBe(2000);
    expect(R1_GLOW_MAX_LEVEL).toBe(4);
  });

  it('stays at full quality under budget, however long', () => {
    expect(feed(Array(900).fill(20)).state.level).toBe(0);
  });

  it('ignores a single slow frame and short spikes', () => {
    expect(feed([5, 5, 300, 5, ...Array(100).fill(5)]).state.level).toBe(0);
    expect(feed([...Array(20).fill(60), ...Array(100).fill(5)]).state.level).toBe(0);
  });

  it('steps one level after 2 s over budget, then needs another 2 s for the next', () => {
    const { levels } = feed(Array(200).fill(40));
    const firstStep = levels.indexOf(1);
    expect(firstStep * FRAME).toBeGreaterThanOrEqual(R1_GLOW_OVER_BUDGET_FOR_MS);
    expect(firstStep * FRAME).toBeLessThan(R1_GLOW_OVER_BUDGET_FOR_MS + 500);
    const secondStep = levels.indexOf(2);
    expect((secondStep - firstStep) * FRAME).toBeGreaterThanOrEqual(R1_GLOW_OVER_BUDGET_FOR_MS);
    expect(Math.max(...levels)).toBeLessThanOrEqual(R1_GLOW_MAX_LEVEL);
  });

  it('never steps back up during the call', () => {
    const down = feed(Array(50).fill(40)).state;
    expect(down.level).toBe(1);
    expect(feed(Array(2000).fill(1), down).state.level).toBe(1);
  });

  it('stops at the static orb', () => {
    expect(feed(Array(2000).fill(100)).state.level).toBe(R1_GLOW_MAX_LEVEL);
  });

  it('ignores nonsense measurements', () => {
    const next = stepR1GlowGovernor(R1_GLOW_GOVERNOR_START, Number.NaN, 0);
    expect(next).toEqual(R1_GLOW_GOVERNOR_START);
    expect(stepR1GlowGovernor(R1_GLOW_GOVERNOR_START, -5, 0)).toEqual(R1_GLOW_GOVERNOR_START);
  });

  it('steps quality down in the order: fewer points, no bloom, the orb redrawn every second frame, static orb', () => {
    expect(r1GlowQuality(0)).toEqual({ points: 900, bloom: true, orbEvery: 1, animate: true });
    expect(r1GlowQuality(1)).toEqual({ points: 450, bloom: true, orbEvery: 1, animate: true });
    expect(r1GlowQuality(2)).toEqual({ points: 450, bloom: false, orbEvery: 1, animate: true });
    expect(r1GlowQuality(3)).toEqual({ points: 450, bloom: false, orbEvery: 2, animate: true });
    expect(r1GlowQuality(4)).toEqual({ points: 450, bloom: false, orbEvery: 2, animate: false });
    expect(r1GlowQuality(99)).toEqual(r1GlowQuality(4));
    expect(r1GlowQuality(-1)).toEqual(r1GlowQuality(0));
  });

  it('no level ever draws anything at reduced resolution: it only drops effects or frames', () => {
    for (let level = 0; level <= R1_GLOW_MAX_LEVEL; level += 1) {
      const quality = r1GlowQuality(level) as unknown as Record<string, unknown>;
      expect(Object.keys(quality).sort(), String(level)).toEqual(['animate', 'bloom', 'orbEvery', 'points']);
      expect(quality).not.toHaveProperty('orbScale');
    }
  });
});

describe('the frame interval (raster and compositing the script time cannot see)', () => {
  /** Cheap frames (5 ms of script) that arrive every `interval` ms. */
  function cheap(count: number, interval: number, start: R1GlowGovernor = R1_GLOW_GOVERNOR_START) {
    let state = start;
    const levels: number[] = [];
    for (let i = 0; i < count; i += 1) {
      state = stepR1GlowGovernor(state, 5, i * interval, i === 0 ? null : interval);
      levels.push(state.level);
    }
    return { state, levels };
  }

  it('pins the interval budget: a clearly starved loop, over 150 ms for 3 s', () => {
    expect(R1_GLOW_INTERVAL_BUDGET_MS).toBe(150);
    expect(R1_GLOW_INTERVAL_OVER_FOR_MS).toBe(3000);
  });

  it('a browser calling rAF at 20 Hz (every draw exactly 100 ms, with jitter) never loses the animation', () => {
    let state: R1GlowGovernor = R1_GLOW_GOVERNOR_START;
    let t = 0;
    for (let i = 0; i < 1200; i += 1) {
      const interval = 100 + (i % 3 === 0 ? 12 : i % 3 === 1 ? -6 : 9);
      t += interval;
      state = stepR1GlowGovernor(state, 5, t, i === 0 ? null : interval);
    }
    expect(state.level).toBe(0);
  });

  it('nor at 24 Hz (83 ms)', () => {
    expect(cheap(900, 1000 / 12).state.level).toBe(0);
  });

  it('steps down when frames arrive 5 a second, though each costs only 5 ms of script, after 3 s', () => {
    const { levels } = cheap(60, 200);
    const firstStep = levels.indexOf(1);
    expect(firstStep).toBeGreaterThan(0);
    expect(firstStep * 200).toBeGreaterThanOrEqual(R1_GLOW_INTERVAL_OVER_FOR_MS);
    expect(firstStep * 200).toBeLessThan(R1_GLOW_INTERVAL_OVER_FOR_MS + 1000);
  });

  it('never steps down at a steady 15 fps, or on one late frame', () => {
    expect(cheap(900, FRAME).state.level).toBe(0);
    let state: R1GlowGovernor = R1_GLOW_GOVERNOR_START;
    for (let i = 0; i < 200; i += 1) state = stepR1GlowGovernor(state, 5, i * FRAME, i === 50 ? 900 : FRAME);
    expect(state.level).toBe(0);
  });

  it('starts the interval afresh after a step', () => {
    const { state } = cheap(60, 200);
    expect(state.level).toBeGreaterThanOrEqual(1);
    const fresh = stepR1GlowGovernor({ ...state, average: null, interval: null, overSince: null, intervalOverSince: null }, 5, 0, null);
    expect(fresh.interval).toBeNull();
  });
});
