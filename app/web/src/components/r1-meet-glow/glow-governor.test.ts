import { describe, expect, it } from 'vitest';
import {
  r1GlowQuality,
  R1_GLOW_FRAME_BUDGET_MS,
  R1_GLOW_INTERVAL_BUDGET_MS,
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

  it('steps quality down in the order: fewer points, no bloom, half-resolution orb, static orb', () => {
    expect(r1GlowQuality(0)).toEqual({ points: 900, bloom: true, orbScale: 1, animate: true });
    expect(r1GlowQuality(1)).toEqual({ points: 450, bloom: true, orbScale: 1, animate: true });
    expect(r1GlowQuality(2)).toEqual({ points: 450, bloom: false, orbScale: 1, animate: true });
    expect(r1GlowQuality(3)).toEqual({ points: 450, bloom: false, orbScale: 0.5, animate: true });
    expect(r1GlowQuality(4)).toEqual({ points: 450, bloom: false, orbScale: 0.5, animate: false });
    expect(r1GlowQuality(99)).toEqual(r1GlowQuality(4));
    expect(r1GlowQuality(-1)).toEqual(r1GlowQuality(0));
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

  it('pins the interval budget: under 10 frames a second', () => {
    expect(R1_GLOW_INTERVAL_BUDGET_MS).toBe(100);
  });

  it('steps down when frames arrive 6 a second, though each costs only 5 ms of script', () => {
    const { levels } = cheap(40, 1000 / 6);
    const firstStep = levels.indexOf(1);
    expect(firstStep).toBeGreaterThan(0);
    expect(firstStep * (1000 / 6)).toBeGreaterThanOrEqual(R1_GLOW_OVER_BUDGET_FOR_MS);
  });

  it('never steps down at a steady 15 fps, or on one late frame', () => {
    expect(cheap(900, FRAME).state.level).toBe(0);
    let state: R1GlowGovernor = R1_GLOW_GOVERNOR_START;
    for (let i = 0; i < 200; i += 1) state = stepR1GlowGovernor(state, 5, i * FRAME, i === 50 ? 900 : FRAME);
    expect(state.level).toBe(0);
  });

  it('starts the interval afresh after a step', () => {
    const { state } = cheap(40, 1000 / 6);
    expect(state.level).toBeGreaterThanOrEqual(1);
    const fresh = stepR1GlowGovernor({ ...state, average: null, interval: null, overSince: null }, 5, 0, null);
    expect(fresh.interval).toBeNull();
  });
});
