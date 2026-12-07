import { describe, expect, it } from 'vitest';
import {
  r1GlowQuality,
  R1_GLOW_CLIMB_COST_MS,
  R1_GLOW_CLIMB_FAIL_WINDOW_MS,
  R1_GLOW_CLIMB_HEALTHY_FOR_MS,
  R1_GLOW_CLIMB_INTERVAL_MS,
  R1_GLOW_CLIMB_MAX_FAILURES,
  R1_GLOW_CLIMB_RETRY_WAIT_MS,
  R1_GLOW_FRAME_BUDGET_MS,
  R1_GLOW_GOVERNOR_START,
  R1_GLOW_INTERVAL_BUDGET_MS,
  R1_GLOW_INTERVAL_OVER_FOR_MS,
  R1_GLOW_MAX_CLIMBS,
  R1_GLOW_MAX_LEVEL,
  R1_GLOW_OVER_BUDGET_FOR_MS,
  R1_GLOW_SETTLE_FRAMES,
  R1_GLOW_SETTLE_LIVE_MS,
  stepR1GlowGovernor,
  type R1GlowGovernor,
} from './glow-governor';

const FRAME = 1000 / 15;

/** A frame source: a clock, the governor, and what each frame cost. */
function machine(start: R1GlowGovernor = R1_GLOW_GOVERNOR_START, t0 = 0) {
  let state = start;
  let now = t0;
  const levels: number[] = [];
  const at: number[] = [];
  return {
    get state() {
      return state;
    },
    get now() {
      return now;
    },
    levels,
    at,
    /** Run frames for `ms` at `interval` ms apart, each costing `cost(level)` ms. */
    run(ms: number, cost: number | ((level: number) => number), options: { interval?: number; live?: boolean } = {}) {
      const interval = options.interval ?? FRAME;
      const live = options.live ?? true;
      const end = now + ms;
      while (now + interval <= end + 1e-6) {
        now += interval;
        const c = typeof cost === 'number' ? cost : cost(state.level);
        state = stepR1GlowGovernor(state, { cost: c, now, interval, live });
        levels.push(state.level);
        at.push(now);
      }
      return state;
    },
    /** Run frames until `until(state)` holds, at most `maxMs`. */
    until(predicate: (s: R1GlowGovernor) => boolean, cost: number | ((level: number) => number), maxMs = 600_000, interval = FRAME) {
      const end = now + maxMs;
      while (!predicate(state) && now < end) this.run(interval, cost, { interval });
      return state;
    },
  };
}

/** A governor that has seen the interview live long enough to judge (the start-up is over). */
function settled() {
  const m = machine();
  m.run(R1_GLOW_SETTLE_LIVE_MS + 1000, 5);
  expect(m.state.settledAt).not.toBeNull();
  return m;
}

describe('the frame-cost governor: pinned constants', () => {
  it('pins the budget: 25 ms for 2 s, 150 ms for 3 s, four steps', () => {
    expect(R1_GLOW_FRAME_BUDGET_MS).toBe(25);
    expect(R1_GLOW_OVER_BUDGET_FOR_MS).toBe(2000);
    expect(R1_GLOW_INTERVAL_BUDGET_MS).toBe(150);
    expect(R1_GLOW_INTERVAL_OVER_FOR_MS).toBe(3000);
    expect(R1_GLOW_MAX_LEVEL).toBe(4);
  });

  it('pins the settling and the climb (owner 2026-12-07)', () => {
    expect(R1_GLOW_SETTLE_LIVE_MS).toBe(20_000);
    expect(R1_GLOW_SETTLE_FRAMES).toBe(30);
    expect(R1_GLOW_CLIMB_COST_MS).toBe(15);
    expect(R1_GLOW_CLIMB_COST_MS).toBe(R1_GLOW_FRAME_BUDGET_MS * 0.6);
    expect(R1_GLOW_CLIMB_INTERVAL_MS).toBe(100);
    expect(R1_GLOW_CLIMB_HEALTHY_FOR_MS).toBe(30_000);
    expect(R1_GLOW_CLIMB_FAIL_WINDOW_MS).toBe(60_000);
    expect(R1_GLOW_CLIMB_RETRY_WAIT_MS).toBe(60_000);
    expect(R1_GLOW_CLIMB_MAX_FAILURES).toBe(2);
    expect(R1_GLOW_MAX_CLIMBS).toBe(6);
  });
});

describe('A. the start-up burst is ignored', () => {
  it('a burst while the page loads and joins (not yet live) changes nothing', () => {
    const m = machine();
    m.run(60_000, 100, { live: false });
    expect(m.state.level).toBe(0);
    expect(m.state.drops).toBe(0);
    expect(m.state.settledAt).toBeNull();
  });

  it('a burst in the first 20 s of the live interview changes nothing, then the averages start afresh', () => {
    const m = machine();
    m.run(5_000, 100, { live: false });
    m.run(R1_GLOW_SETTLE_LIVE_MS - 500, 100);
    expect(m.state.level).toBe(0);
    expect(m.state.settledAt).toBeNull();
    // Settled: the averages are fresh, so the burst before does not count towards a step.
    m.until((s) => s.settledAt !== null, 100);
    expect(m.state.average).toBeNull();
    expect(m.state.overSince).toBeNull();
    // Healthy from here on: never a step.
    m.run(120_000, 5);
    expect(m.state.level).toBe(0);
    expect(m.state.drops).toBe(0);
  });

  it('settling needs 20 s of continuous live AND 30 completed frames', () => {
    // A very slow loop: 2 frames a second. 20 s live is only 40 frames, so frames decide too.
    const slow = machine();
    slow.run(20_000, 5, { interval: 1000 });
    expect(slow.state.settledAt).toBeNull();
    slow.run(10_000, 5, { interval: 1000 });
    expect(slow.state.settledAt).not.toBeNull();
    // A live run broken before 20 s starts again.
    const broken = machine();
    broken.run(15_000, 5);
    broken.run(1_000, 5, { live: false });
    broken.run(15_000, 5);
    expect(broken.state.settledAt).toBeNull();
    broken.run(6_000, 5);
    expect(broken.state.settledAt).not.toBeNull();
  });

  it('the same burst after settling steps down (cost), then each further step needs another 2 s', () => {
    const m = settled();
    const from = m.now;
    m.until((s) => s.level === 1, 40);
    const first = m.now - from;
    expect(first).toBeGreaterThanOrEqual(R1_GLOW_OVER_BUDGET_FOR_MS);
    expect(first).toBeLessThan(R1_GLOW_OVER_BUDGET_FOR_MS + 500);
    expect(m.state.lastDrop).toBe('cost');
    expect(m.state.average).toBeNull();
    const second = m.now;
    m.until((s) => s.level === 2, 40);
    expect(m.now - second).toBeGreaterThanOrEqual(R1_GLOW_OVER_BUDGET_FOR_MS);
    m.until((s) => s.level === R1_GLOW_MAX_LEVEL, 100);
    m.run(10_000, 100);
    expect(m.state.level).toBe(R1_GLOW_MAX_LEVEL);
  });

  it('a starved interval after settling steps down, and the reason says interval', () => {
    const m = settled();
    m.run(4_000, 5, { interval: 200 });
    expect(m.state.level).toBe(1);
    expect(m.state.lastDrop).toBe('interval');
  });

  it('a single slow frame or a short spike never counts, settled or not', () => {
    const m = settled();
    m.run(FRAME, 300);
    m.run(10_000, 5);
    m.run(20 * FRAME, 60);
    m.run(10_000, 5);
    expect(m.state.level).toBe(0);
  });

  it('a browser calling rAF at 20 Hz or 24 Hz never loses the animation', () => {
    const m = settled();
    m.run(60_000, 5, { interval: 100 });
    m.run(60_000, 5, { interval: 1000 / 12 });
    expect(m.state.level).toBe(0);
  });

  it('records the first drop in page time and in live time', () => {
    const m = machine(R1_GLOW_GOVERNOR_START, 44_000);
    m.run(10_000, 5, { live: false });
    const liveFrom = m.now;
    m.run(R1_GLOW_SETTLE_LIVE_MS + 5_000, 5);
    m.until((s) => s.level === 1, 40);
    expect(m.state.firstDropAt).toBe(m.now);
    expect(m.state.firstDropLiveMs).toBeCloseTo(m.now - liveFrom - FRAME, 0);
    m.until((s) => s.level === 2, 40);
    // Only the first.
    expect(m.state.firstDropAt).toBeLessThan(m.now);
    expect(m.state.drops).toBe(2);
  });
});

describe('B. the governor climbs back', () => {
  it('healthy (with headroom) for 30 s at the current level climbs ONE level, and the averages start again', () => {
    const m = settled();
    m.until((s) => s.level === 1, 40);
    const dropped = m.now;
    m.until((s) => s.level === 0, 5, 120_000);
    expect(m.state.level).toBe(0);
    const took = m.now - dropped;
    expect(took).toBeGreaterThanOrEqual(R1_GLOW_CLIMB_HEALTHY_FOR_MS);
    expect(took).toBeLessThan(R1_GLOW_CLIMB_HEALTHY_FOR_MS + 1_000);
    expect(m.state.climbs).toBe(1);
    expect(m.state.average).toBeNull();
  });

  it('climbs one level at a time, 30 s each, from the static orb back to full', () => {
    const m = settled();
    m.until((s) => s.level === 4, 100);
    const levels: number[] = [];
    const from = m.now;
    for (let level = 3; level >= 0; level -= 1) {
      m.until((s) => s.level === level, 5, 60_000);
      levels.push(m.state.level);
    }
    expect(levels).toEqual([3, 2, 1, 0]);
    expect(m.now - from).toBeGreaterThanOrEqual(4 * R1_GLOW_CLIMB_HEALTHY_FOR_MS);
    expect(m.state.climbs).toBe(4);
  });

  it('under budget but without headroom never climbs (cost 20 ms, or frames 110 ms apart)', () => {
    const cost = settled();
    cost.until((s) => s.level === 1, 40);
    cost.run(300_000, 20);
    expect(cost.state.level).toBe(1);
    const interval = settled();
    interval.until((s) => s.level === 1, 40);
    interval.run(300_000, 5, { interval: 110 });
    expect(interval.state.level).toBe(1);
  });

  it('a level that fails again soon after a climb waits longer, and after two failures it is the ceiling', () => {
    // The machine holds level 1 but not level 0: 30 ms at full, 8 ms at level 1.
    const cost = (level: number) => (level === 0 ? 30 : 8);
    const m = settled();
    m.until((s) => s.level === 1, cost);
    expect(m.state.climbs).toBe(0);
    // First climb after 30 s; it fails within 2-3 s.
    m.until((s) => s.climbs === 1, cost);
    const climbedAt = m.now;
    m.until((s) => s.level === 1, cost);
    expect(m.now - climbedAt).toBeLessThan(R1_GLOW_CLIMB_FAIL_WINDOW_MS);
    expect(m.state.failures[0]).toBe(1);
    expect(m.state.ceiling).toBe(0);
    const failedAt = m.now;
    // The second attempt waits the back-off, not just 30 s.
    m.until((s) => s.climbs === 2, cost);
    expect(m.now - failedAt).toBeGreaterThanOrEqual(R1_GLOW_CLIMB_RETRY_WAIT_MS);
    m.until((s) => s.level === 1, cost);
    expect(m.state.failures[0]).toBe(2);
    expect(m.state.ceiling).toBe(1);
    // The rest of the call: level 1, however healthy.
    m.run(900_000, cost);
    expect(m.state.level).toBe(1);
    expect(m.state.climbs).toBe(2);
    expect(m.state.drops).toBe(3);
    expect(m.state.lastDrop).toBe('cost');
  });

  it('a drop long after a climb is not a failed climb', () => {
    const m = settled();
    m.until((s) => s.level === 1, 40);
    m.until((s) => s.level === 0, 5);
    m.run(R1_GLOW_CLIMB_FAIL_WINDOW_MS + 5_000, 5);
    m.until((s) => s.level === 1, 40);
    expect(m.state.failures).toEqual([0, 0, 0, 0, 0]);
    expect(m.state.ceiling).toBe(0);
  });

  it('no thrash between 4 and 3 on a machine that cannot draw at all', () => {
    // Drawing always costs 60 ms; the static orb (level 4) draws nothing and costs 1 ms.
    const cost = (level: number) => (level === 4 ? 1 : 60);
    const m = settled();
    m.until((s) => s.level === 4, cost);
    const reached = m.now;
    const changes: Array<{ at: number; level: number }> = [];
    let last = m.state.level;
    for (let t = 0; t < 30 * 60_000; t += FRAME) {
      m.run(FRAME, cost);
      if (m.state.level !== last) {
        changes.push({ at: Math.round(m.now - reached), level: m.state.level });
        last = m.state.level;
      }
    }
    // Two attempts at level 3 (each a few seconds of animation), then the static orb for good.
    expect(changes.map((change) => change.level)).toEqual([3, 4, 3, 4]);
    expect(m.state.ceiling).toBe(4);
    expect(m.state.failures[3]).toBe(2);
    expect(m.state.level).toBe(4);
    expect(changes[2].at - changes[1].at).toBeGreaterThanOrEqual(R1_GLOW_CLIMB_RETRY_WAIT_MS);
  });

  it('never climbs more than the per-call limit, so a marginal machine cannot keep changing its look', () => {
    // Holds each climb a little past the failure window, then drops: never a "failed" climb.
    const m = settled();
    let phaseStart = m.now;
    let phase: 'over' | 'ok' = 'over';
    for (let t = 0; t < 120 * 60_000; t += FRAME) {
      const cost = phase === 'over' ? 40 : 5;
      const before = m.state.level;
      m.run(FRAME, cost);
      if (m.state.level < before) {
        phase = 'ok';
        phaseStart = m.now;
      } else if (m.state.level > before) {
        phase = 'ok';
        phaseStart = m.now;
      } else if (phase === 'ok' && m.state.level === 0 && m.now - phaseStart > R1_GLOW_CLIMB_FAIL_WINDOW_MS + 1_000) {
        phase = 'over';
      }
    }
    expect(m.state.climbs).toBe(R1_GLOW_MAX_CLIMBS);
    expect(m.state.failures).toEqual([0, 0, 0, 0, 0]);
    expect(m.state.level).toBe(1);
  });
});

describe('C. the bookkeeping', () => {
  it('time at each level adds up to the time measured, and the cost at each level is the last average there', () => {
    const cost = (level: number) => [30, 20, 12, 8, 1][level];
    const m = machine();
    m.run(5_000, 5, { live: false });
    m.run(R1_GLOW_SETTLE_LIVE_MS + 1_000, 5);
    m.until((s) => s.level === 1, cost);
    m.run(60_000, cost);
    const s = m.state;
    expect(s.level).toBe(1);
    const total = s.levelMs.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeCloseTo(m.now - FRAME, 0);
    expect(s.levelMs[1]).toBeGreaterThan(59_000);
    expect(s.levelMs[2] + s.levelMs[3] + s.levelMs[4]).toBe(0);
    // Level 0's cost is its average when it left (over budget); level 1's is current.
    expect(s.levelCost[0]).toBeGreaterThan(R1_GLOW_FRAME_BUDGET_MS);
    expect(s.levelCost[1]).toBeCloseTo(20, 0);
    expect(s.levelCost[2]).toBeNull();
    expect(s.levelCost[4]).toBeNull();
  });

  it('level 4 never records a cost: nothing is drawn there', () => {
    const m = settled();
    m.until((s) => s.level === 4, 100);
    m.run(10_000, 1);
    expect(m.state.levelCost[4]).toBeNull();
    expect(m.state.levelCost[3]).toBeGreaterThan(R1_GLOW_FRAME_BUDGET_MS);
  });

  it('is deterministic and pure: the same frames give the same state, and the input is never changed', () => {
    const a = settled();
    const b = settled();
    a.until((s) => s.level === 2, 40);
    b.until((s) => s.level === 2, 40);
    expect(a.state).toEqual(b.state);
    const frozen = Object.freeze({ ...a.state });
    const next = stepR1GlowGovernor(frozen, { cost: 40, now: a.now + FRAME, interval: FRAME, live: true });
    expect(next).not.toBe(frozen);
    expect(frozen.level).toBe(2);
  });

  it('ignores nonsense measurements', () => {
    expect(stepR1GlowGovernor(R1_GLOW_GOVERNOR_START, { cost: Number.NaN, now: 0, interval: null, live: true }))
      .toEqual(R1_GLOW_GOVERNOR_START);
    expect(stepR1GlowGovernor(R1_GLOW_GOVERNOR_START, { cost: -5, now: 0, interval: null, live: true }))
      .toEqual(R1_GLOW_GOVERNOR_START);
    expect(stepR1GlowGovernor(R1_GLOW_GOVERNOR_START, { cost: 5, now: Number.POSITIVE_INFINITY, interval: null, live: true }))
      .toEqual(R1_GLOW_GOVERNOR_START);
  });
});

describe('what each level draws', () => {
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
