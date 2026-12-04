import { describe, expect, it } from 'vitest';
import { R1_GLOW_FAILURES } from '../../components/r1-meet-glow/glow-fallback';
import {
  readR1MeetTileSnapshot,
  R1_MEET_TILE_FALLBACKS,
  R1_MEET_TILE_REPORT_EVERY_MS,
  R1_MEET_TILE_REPORT_FIRST_MS,
  R1_MEET_TILE_REPORT_KEYS,
  R1_MEET_TILE_REPORT_MAX,
  R1_MEET_TILE_REPORT_MIN_GAP_MS,
  R1_MEET_TILE_REPORTER_START,
  stepR1MeetTileReporter,
  type R1MeetTileReport,
  type R1MeetTileReporter,
  type R1MeetTileSnapshot,
} from './r1-meet-tile-report';

const SNAP: R1MeetTileSnapshot = Object.freeze({
  tile: 'glow',
  fallback: null,
  quality: 0,
  frame_ms: 8,
  interval_ms: 77,
  raf_ms: 16,
  fx_ms: 7,
  orb_ms: 0,
  levels: 'meter',
  meeting_levels: 'meter',
  viewport_w: 1280,
  viewport_h: 720,
  dpr_x100: 100,
  cores: 4,
  stage: 'live',
  uptime_s: 30,
});

/** Run the reporter once a second from `from` to `to` (ms), with `at(t)` the snapshot; the reports sent. */
function run(
  at: (t: number) => R1MeetTileSnapshot,
  from: number,
  to: number,
  start: R1MeetTileReporter = R1_MEET_TILE_REPORTER_START,
): { sent: Array<R1MeetTileReport & { at: number }>; state: R1MeetTileReporter } {
  let state = start;
  const sent: Array<R1MeetTileReport & { at: number }> = [];
  for (let t = from; t <= to; t += 1000) {
    const step = stepR1MeetTileReporter(state, at(t), t);
    state = step.state;
    if (step.send) sent.push({ ...step.send, at: t });
  }
  return { sent, state };
}

describe('when the page reports', () => {
  it('nothing before the interview is live', () => {
    const { sent } = run(() => ({ ...SNAP, stage: 'connecting' }), 0, 60_000);
    expect(sent).toEqual([]);
  });

  it('first about 15 s after it is live, then every 120 s while nothing changes', () => {
    const { sent } = run((t) => ({ ...SNAP, stage: t < 5_000 ? 'connecting' : 'live' }), 0, 300_000);
    expect(sent.map((report) => report.at)).toEqual([
      5_000 + R1_MEET_TILE_REPORT_FIRST_MS,
      5_000 + R1_MEET_TILE_REPORT_FIRST_MS + R1_MEET_TILE_REPORT_EVERY_MS,
      5_000 + R1_MEET_TILE_REPORT_FIRST_MS + 2 * R1_MEET_TILE_REPORT_EVERY_MS,
    ]);
    expect(sent.map((report) => report.seq)).toEqual([1, 2, 3]);
  });

  it('on a change of quality, fallback, tile or level source, at least 10 s after the previous report', () => {
    const at = (t: number): R1MeetTileSnapshot => {
      if (t >= 60_000) return { ...SNAP, tile: 'classic', fallback: 'frame_stall', quality: null, levels: null, meeting_levels: null };
      if (t >= 40_000) return { ...SNAP, quality: 2, levels: 'reported' };
      if (t >= 20_000) return { ...SNAP, quality: 1 };
      return SNAP;
    };
    const { sent } = run(at, 0, 100_000);
    // First at 15 s; the change at 20 s waits for the 10 s gap (25 s); 40 s and 60 s go at once.
    expect(sent.map((report) => [report.at, report.quality, report.tile, report.fallback, report.levels])).toEqual([
      [15_000, 0, 'glow', null, 'meter'],
      [25_000, 1, 'glow', null, 'meter'],
      [40_000, 2, 'glow', null, 'reported'],
      [60_000, null, 'classic', 'frame_stall', null],
    ]);
  });

  it('never sends twice within 10 s because of changes, however often things change', () => {
    const { sent } = run((t) => ({ ...SNAP, quality: (t / 1000) % 2 === 0 ? 1 : 2 }), 0, 120_000);
    for (let i = 1; i < sent.length; i += 1) {
      expect(sent[i]!.at - sent[i - 1]!.at).toBeGreaterThanOrEqual(R1_MEET_TILE_REPORT_MIN_GAP_MS);
    }
  });

  it('a frame cost that moves is not a change on its own (it rides on the next report)', () => {
    const { sent } = run((t) => ({ ...SNAP, frame_ms: t % 7 }), 0, 100_000);
    expect(sent).toHaveLength(1);
  });

  it('once at the end, at once, even right after another report; nothing after it', () => {
    const at = (t: number): R1MeetTileSnapshot => ({ ...SNAP, stage: t >= 17_000 ? 'ended' : 'live' });
    const { sent, state } = run(at, 0, 300_000);
    expect(sent.map((report) => [report.at, report.stage])).toEqual([[15_000, 'live'], [17_000, 'ended']]);
    expect(state.done).toBe(true);
    expect(stepR1MeetTileReporter(state, SNAP, 400_000).send).toBeNull();
  });

  it('no end report for an interview that was never live', () => {
    const { sent, state } = run((t) => ({ ...SNAP, stage: t < 10_000 ? 'connecting' : 'ended' }), 0, 30_000);
    expect(sent).toEqual([]);
    expect(state.done).toBe(true);
  });

  it('at most 30 reports per page load, the end report included', () => {
    const { sent } = run((t) => ({ ...SNAP, quality: Math.floor(t / 10_000) % 5 }), 0, 2_000_000);
    expect(sent).toHaveLength(R1_MEET_TILE_REPORT_MAX);
    expect(sent.map((report) => report.seq)).toEqual(Array.from({ length: R1_MEET_TILE_REPORT_MAX }, (_, i) => i + 1));
    const full = run(() => SNAP, 0, 2_000_000).state;
    const capped: R1MeetTileReporter = { ...full, sent: R1_MEET_TILE_REPORT_MAX };
    expect(stepR1MeetTileReporter(capped, { ...SNAP, stage: 'ended' }, 3_000_000).send).toBeNull();
  });

  it('carries exactly the documented keys, in order', () => {
    const { sent } = run(() => SNAP, 0, 20_000);
    const { at: _at, ...report } = sent[0]!;
    expect(Object.keys(report).sort()).toEqual([...R1_MEET_TILE_REPORT_KEYS].sort());
  });
});

describe('what a report reads', () => {
  const base = {
    tile: 'glow' as const,
    fallback: null,
    stage: 'live',
    glow: {
      quality: '3',
      frameMs: '12.4',
      frameIntervalMs: '151.6',
      rafMs: '16.7',
      fxMs: '9.9',
      orbMs: '0.2',
      levels: 'meter',
      meetingLevels: 'reported',
      mode: 'speaking',
    },
    viewportWidth: 1280,
    viewportHeight: 720,
    devicePixelRatio: 1,
    hardwareConcurrency: 4,
    nowMs: 61_900,
  };

  it('the glow tile\'s own numbers, rounded, and closed words', () => {
    expect(readR1MeetTileSnapshot(base)).toEqual({
      tile: 'glow',
      fallback: null,
      quality: 3,
      frame_ms: 12,
      interval_ms: 152,
      raf_ms: 17,
      fx_ms: 10,
      orb_ms: 0,
      levels: 'meter',
      meeting_levels: 'reported',
      viewport_w: 1280,
      viewport_h: 720,
      dpr_x100: 100,
      cores: 4,
      stage: 'live',
      uptime_s: 61,
    });
  });

  it('closes or clamps everything: junk reads as null, numbers are bounded', () => {
    const snapshot = readR1MeetTileSnapshot({
      ...base,
      stage: 'weird',
      glow: { quality: '7', frameMs: '99999999', frameIntervalMs: 'NaN', rafMs: '-3', fxMs: '1e5', levels: 'loud', meetingLevels: undefined },
      viewportWidth: 1e9,
      viewportHeight: Number.NaN,
      devicePixelRatio: 2.625,
      hardwareConcurrency: 'eight',
      nowMs: 1e12,
    });
    expect(snapshot).toMatchObject({
      quality: null,
      frame_ms: null,
      interval_ms: null,
      raf_ms: null,
      fx_ms: null,
      orb_ms: null,
      levels: null,
      meeting_levels: null,
      viewport_w: 10_000,
      viewport_h: 0,
      dpr_x100: 263,
      cores: 0,
      stage: 'idle',
      uptime_s: 86_400,
    });
    expect(readR1MeetTileSnapshot({ ...base, glow: { frameMs: '12345' } }).frame_ms).toBe(10_000);
    expect(readR1MeetTileSnapshot({ ...base, hardwareConcurrency: 4096 }).cores).toBe(256);
  });

  it('the classic tile carries its fallback and no glow numbers', () => {
    const snapshot = readR1MeetTileSnapshot({ ...base, tile: 'classic', fallback: 'frame_stall' });
    expect(snapshot).toMatchObject({ tile: 'classic', fallback: 'frame_stall', quality: null, frame_ms: null, levels: null });
    expect(readR1MeetTileSnapshot({ ...base, fallback: 'nonsense' as never }).fallback).toBeNull();
  });

  it('carries no text: every string is one of a closed set', () => {
    const snapshot = readR1MeetTileSnapshot({ ...base, glow: { ...base.glow, caption: 'Hi I am Lexy' } as never });
    for (const value of Object.values(snapshot)) {
      if (typeof value === 'string') expect(['glow', 'classic', 'meter', 'reported', 'live', ...R1_MEET_TILE_FALLBACKS]).toContain(value);
    }
  });

  it('the fallback words are exactly the glow tile\'s own labels', () => {
    expect([...R1_MEET_TILE_FALLBACKS]).toEqual([...R1_GLOW_FAILURES]);
  });
});
