import { describe, expect, it } from 'vitest';
import {
  HIKU_FOUND_MS,
  HIKU_LISTEN_MS,
  HIKU_SLEEP_MS,
  HIKU_SUCCESS_MS,
  HIKU_SURPRISES,
  hikuLook,
  hikuMood,
  hikuMoodIsStill,
  hikuPointCount,
  hikuShouldRun,
  nextSurprise,
  type HikuMoodFacts,
} from '../character';

const NOW = 1_000_000;
const base: HikuMoodFacts = { problem: false, waiting: false, moment: null, typedAt: null, activeAt: NOW, now: NOW };

describe('hikuMood', () => {
  it('idle by default, listening while typing, asleep after a long quiet', () => {
    expect(hikuMood(base)).toBe('idle');
    expect(hikuMood({ ...base, typedAt: NOW - 200 })).toBe('listening');
    expect(hikuMood({ ...base, typedAt: NOW - HIKU_LISTEN_MS })).toBe('idle');
    expect(hikuMood({ ...base, activeAt: NOW - HIKU_SLEEP_MS })).toBe('asleep');
    expect(hikuMood({ ...base, activeAt: NOW - HIKU_SLEEP_MS + 1 })).toBe('idle');
  });

  it('thinking while something is on its way; a moment beats it, a problem beats everything', () => {
    expect(hikuMood({ ...base, waiting: true })).toBe('thinking');
    expect(hikuMood({ ...base, waiting: true, typedAt: NOW })).toBe('thinking');
    expect(hikuMood({ ...base, waiting: true, moment: { kind: 'found', at: NOW - 100 } })).toBe('found');
    expect(hikuMood({ ...base, moment: { kind: 'found', at: NOW - HIKU_FOUND_MS } })).toBe('idle');
    expect(hikuMood({ ...base, moment: { kind: 'success', at: NOW - 100 } })).toBe('success');
    expect(hikuMood({ ...base, moment: { kind: 'success', at: NOW - HIKU_SUCCESS_MS } })).toBe('idle');
    expect(hikuMood({ ...base, problem: true, waiting: true, moment: { kind: 'success', at: NOW } })).toBe('worried');
    // Sleep never hides a problem, and a wait wakes it.
    expect(hikuMood({ ...base, problem: true, activeAt: 0 })).toBe('worried');
    expect(hikuMood({ ...base, waiting: true, activeAt: 0 })).toBe('thinking');
  });

  it('worried and asleep are still', () => {
    expect(hikuMoodIsStill('worried')).toBe(true);
    expect(hikuMoodIsStill('asleep')).toBe(true);
    expect(hikuMoodIsStill('found')).toBe(false);
  });
});

describe('surprises', () => {
  it('at least three, never the same twice in a row, each reachable', () => {
    expect(HIKU_SURPRISES.length).toBeGreaterThanOrEqual(3);
    const seen = new Set<string>();
    let previous: (typeof HIKU_SURPRISES)[number] | null = null;
    for (let i = 0; i < 200; i += 1) {
      const next = nextSurprise(previous, (i * 0.381966) % 1);
      expect(next).not.toBe(previous);
      seen.add(next);
      previous = next;
    }
    expect([...seen].sort()).toEqual([...HIKU_SURPRISES].sort());
    expect(HIKU_SURPRISES).toContain(nextSurprise(null, 0.999999));
  });
});

describe('when the engine draws', () => {
  it('only on screen, in a visible tab, with motion allowed and the person around', () => {
    const on = { visible: true, hidden: false, reducedMotion: false, idleMs: 0 };
    expect(hikuShouldRun(on)).toBe(true);
    expect(hikuShouldRun({ ...on, visible: false })).toBe(false);
    expect(hikuShouldRun({ ...on, hidden: true })).toBe(false);
    expect(hikuShouldRun({ ...on, reducedMotion: true })).toBe(false);
    expect(hikuShouldRun({ ...on, idleMs: HIKU_SLEEP_MS })).toBe(false);
  });

  it('fewer points on a small character', () => {
    expect(hikuPointCount(90)).toBeLessThan(hikuPointCount(168));
    expect(hikuPointCount(168)).toBeLessThan(hikuPointCount(300));
  });
});

describe('where the eyes look', () => {
  it('toward the target, saturating far away; straight ahead without one', () => {
    expect(hikuLook({ x: 0, y: 0 }, null)).toEqual({ x: 0, y: 0 });
    expect(hikuLook({ x: 0, y: 0 }, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    const far = hikuLook({ x: 0, y: 0 }, { x: 10_000, y: 0 });
    expect(far.x).toBeCloseTo(1);
    expect(far.y).toBeCloseTo(0);
    const near = hikuLook({ x: 0, y: 0 }, { x: 0, y: 36 });
    expect(near.y).toBeCloseTo(0.1);
  });
});
