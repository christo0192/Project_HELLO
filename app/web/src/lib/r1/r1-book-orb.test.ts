import { describe, expect, it } from 'vitest';
import {
  R1_BOOK_ORB_FAILURES,
  R1_BOOK_ORB_FRAME_MS,
  R1_BOOK_ORB_IDLE_MS,
  R1_BOOK_ORB_MAX_POINTS,
  R1_BOOK_ORB_MIN_POINTS,
  r1BookOrbMode,
  r1BookOrbPoints,
  r1BookOrbRadius,
  r1BookOrbShouldRun,
  type R1BookOrbFacts,
} from './r1-book-orb';

const calm: R1BookOrbFacts = { loading: false, busy: false, confirmed: false, problem: false };

describe('r1BookOrbMode: how the orb looks from what the page knows', () => {
  it('glows steadily when nothing is happening', () => {
    expect(r1BookOrbMode(calm)).toBe('idle');
  });

  it('grows in while the page is reading, whatever else is true', () => {
    expect(r1BookOrbMode({ ...calm, loading: true })).toBe('loading');
    expect(r1BookOrbMode({ loading: true, busy: true, confirmed: true, problem: true })).toBe('loading');
  });

  it('sorts into bands while a booking is on its way, even with an earlier problem', () => {
    expect(r1BookOrbMode({ ...calm, busy: true })).toBe('think');
    expect(r1BookOrbMode({ ...calm, busy: true, problem: true })).toBe('think');
  });

  it('settles when booked, and turns grey only while a problem shows', () => {
    expect(r1BookOrbMode({ ...calm, confirmed: true })).toBe('confirmed');
    expect(r1BookOrbMode({ ...calm, problem: true })).toBe('dim');
    // The problem is fixed: the orb comes back.
    expect(r1BookOrbMode({ ...calm, problem: false })).toBe('idle');
  });
});

describe('r1BookOrbShouldRun: when the orb may animate', () => {
  const on = { visible: true, hidden: false, reducedMotion: false, idleMs: 0 };

  it('runs on screen, in a visible tab, with motion allowed and a person present', () => {
    expect(r1BookOrbShouldRun(on)).toBe(true);
    expect(r1BookOrbShouldRun({ ...on, idleMs: R1_BOOK_ORB_IDLE_MS - 1 })).toBe(true);
  });

  it('pauses off screen, in a hidden tab, with motion reduced, and after long idleness', () => {
    expect(r1BookOrbShouldRun({ ...on, visible: false })).toBe(false);
    expect(r1BookOrbShouldRun({ ...on, hidden: true })).toBe(false);
    expect(r1BookOrbShouldRun({ ...on, reducedMotion: true })).toBe(false);
    expect(r1BookOrbShouldRun({ ...on, idleMs: R1_BOOK_ORB_IDLE_MS })).toBe(false);
  });
});

describe('the size of the orb and its shell of points', () => {
  it('draws the most points on a laptop and the fewest on the phone mark', () => {
    // The laptop panel: a 400 px box.
    expect(r1BookOrbPoints(r1BookOrbRadius(400, 400))).toBe(R1_BOOK_ORB_MAX_POINTS);
    // The phone header: a 96 px box.
    expect(r1BookOrbPoints(r1BookOrbRadius(96, 96))).toBe(R1_BOOK_ORB_MIN_POINTS);
    // The phone outcome card: a 220 px box, in between.
    const card = r1BookOrbPoints(r1BookOrbRadius(220, 220));
    expect(card).toBeGreaterThan(R1_BOOK_ORB_MIN_POINTS);
    expect(card).toBeLessThan(R1_BOOK_ORB_MAX_POINTS);
  });

  it('never asks for a broken count', () => {
    for (const radius of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(r1BookOrbPoints(radius)).toBe(R1_BOOK_ORB_MIN_POINTS);
    }
    expect(r1BookOrbRadius(0, 400)).toBe(0);
    expect(r1BookOrbRadius(430, 860)).toBe(100);
  });

  it('is capped at 30 frames a second', () => {
    expect(R1_BOOK_ORB_FRAME_MS).toBeCloseTo(1000 / 30);
  });

  it('has a closed list of fallback reasons', () => {
    expect([...R1_BOOK_ORB_FAILURES]).toEqual([
      'unsupported',
      'chunk_load',
      'canvas_unsupported',
      'wasm_load',
      'riv_load',
      'riv_shape',
      'load_timeout',
      'frame_error',
    ]);
  });
});
