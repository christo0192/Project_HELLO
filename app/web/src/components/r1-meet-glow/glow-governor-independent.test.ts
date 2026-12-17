/**
 * Independent tests of the glow tile governor's tuning (2026-12-18, `R1_MEET_TILE_GOVERNOR` and
 * `R1_MEET_TILE_MAX_QUALITY`), written from the audio root-cause report (section 4, fix 2) and the
 * switch definitions, not from the implementation:
 *
 *   - hold (the default) with no limit is today's governor on every frame: the traces below were
 *     recorded from origin/main's `glow-governor.ts` (8564ffc1) with the same scripts and are
 *     compared here, field for field, through every way the default can be spelled;
 *   - gentle starts at reduced quality, never climbs while settling, climbs one level at a time only
 *     after sustained headroom and never on a frame where she is speaking, and still steps down at once;
 *   - a limit of 1 to 4 is never exceeded, in either mode, on any frame.
 *
 * The scripts are closed loops: what a frame costs depends on the level the governor chose, with the
 * report's numbers (laptop 13-15 ms; bot 42-82 ms at full quality, 3-11 ms at level 3).
 */
import { describe, expect, it } from 'vitest';
import {
  r1GlowGovernorStart,
  R1_GLOW_GOVERNOR_START,
  R1_GLOW_TUNING_DEFAULT,
  stepR1GlowGovernor,
  type R1GlowGovernor,
  type R1GlowTuning,
} from './glow-governor';

// ---- The scripts (identical to the harness that recorded the origin/main traces) ----

/** A seeded PRNG (mulberry32): the same seed gives the same script on every machine. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Speech = 'none' | 'always' | 'flicker' | 'sentences' | 'undefined' | 'random';

/** One scripted call: page time, when it is live, what a frame costs at each level, gaps, speech. */
interface CallScript {
  readonly name: string;
  readonly seed: number;
  /** Page time before the interview goes live (ms). */
  readonly preLiveMs: number;
  /** Live time (ms). */
  readonly liveMs: number;
  /** Cost (ms) of a frame at each level 0..4, before jitter. */
  readonly levelCost: readonly [number, number, number, number, number];
  /** Relative cost jitter (0.1 = +-10 %). */
  readonly jitter: number;
  /** Probability of a one-frame spike (a GC pause) of `spikeMs`. */
  readonly spikeP?: number;
  readonly spikeMs?: number;
  /** Extra cost while not yet live (page load, WASM, joining). */
  readonly preLiveExtraMs?: number;
  /** [from, to) live-time windows where the cost is multiplied by `factor`. */
  readonly bursts?: readonly (readonly [number, number, number])[];
  /** [at, ms] page-time gaps: the loop stops (a hidden tab, a stall) and `now` jumps. */
  readonly gaps?: readonly (readonly [number, number])[];
  /** [from, to) live-time windows where the interview is not live (a break). */
  readonly breaks?: readonly (readonly [number, number])[];
  /** [from, to) live-time windows where rAF itself is slow (ms per frame), whatever the cost. */
  readonly slowRaf?: readonly (readonly [number, number, number])[];
  /** Probability of a junk cost (NaN, -1, Infinity). */
  readonly junkP?: number;
  readonly speech: Speech;
}

interface ScriptFrame {
  cost: number;
  now: number;
  interval: number | null;
  live: boolean;
  speaking?: boolean;
}

const FRAME_MS = 1000 / 15;

/** Runs `script` through a governor; each frame's cost depends on the level the governor is at. */
function runScript<S extends { level: number }>(script: CallScript, start: S, step: (state: S, frame: ScriptFrame) => S): S[] {
  const rng = seeded(script.seed);
  const states: S[] = [];
  let state = start;
  let now = 0;
  let previousDone: number | null = null;
  let previousLevel = state.level;
  const end = script.preLiveMs + script.liveMs;
  const gaps = [...(script.gaps ?? [])];
  let frameIndex = 0;
  let speakingOn = false;
  let speechFlipAt = 0;
  while (now < end) {
    const liveT = now - script.preLiveMs;
    const inWindow = (w: readonly (readonly [number, number, ...number[]])[] | undefined) =>
      (w ?? []).find(([from, to]) => liveT >= from && liveT < to);
    const live = liveT >= 0 && inWindow(script.breaks) === undefined;
    const level = Math.max(0, Math.min(4, state.level));
    let cost = script.levelCost[level]! * (1 + (rng() * 2 - 1) * script.jitter);
    if (liveT < 0) cost += script.preLiveExtraMs ?? 0;
    const burst = inWindow(script.bursts);
    if (burst !== undefined) cost *= burst[2]!;
    if (script.spikeP !== undefined && rng() < script.spikeP) cost += script.spikeMs ?? 40;
    if (script.junkP !== undefined && rng() < script.junkP) {
      const pick = rng();
      cost = pick < 0.34 ? Number.NaN : pick < 0.67 ? -1 : Number.POSITIVE_INFINITY;
    }
    const raf = inWindow(script.slowRaf);
    const frameGap = Math.max(raf === undefined ? FRAME_MS : raf[2]!, Number.isFinite(cost) && cost > 0 ? cost + 4 : 0);
    now += frameGap * (1 + (rng() * 2 - 1) * 0.03);
    if (gaps.length > 0 && now >= gaps[0]![0]) now += gaps.shift()![1];
    let speaking: boolean | undefined;
    switch (script.speech) {
      case 'none': speaking = false; break;
      case 'always': speaking = true; break;
      case 'flicker': speaking = frameIndex % 2 === 0; break;
      case 'undefined': speaking = undefined; break;
      case 'random': speaking = rng() < 0.5; break;
      case 'sentences':
        if (now >= speechFlipAt) {
          speakingOn = !speakingOn;
          speechFlipAt = now + (speakingOn ? 3000 + rng() * 6000 : 800 + rng() * 2500);
        }
        speaking = speakingOn;
        break;
    }
    const frame: ScriptFrame = {
      cost,
      now,
      interval: previousDone === null ? null : now - previousDone,
      live,
      ...(script.speech === 'undefined' ? {} : { speaking }),
    };
    state = step(state, frame);
    states.push(state);
    // The engine starts the interval again after any change of level.
    previousDone = state.level === previousLevel ? now : null;
    previousLevel = state.level;
    frameIndex += 1;
  }
  return states;
}

/** FNV-1a over the JSON of every state: one number that changes when any field of any frame does. */
function traceHash(states: readonly unknown[]): string {
  let h = 0x811c9dc5;
  for (const state of states) {
    const text = JSON.stringify(state);
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, '0');
}

/** Bot costs (report section 2): full quality `full` ms, level 3 at 3-11 ms, level 4 nothing. */
const bot = (full: number): readonly [number, number, number, number, number] => [full, full * 0.8, full * 0.6, 7, 0.8];
/** Laptop costs (report: 13-15 ms at full quality). */
const LAPTOP: readonly [number, number, number, number, number] = [14, 10.5, 8, 5, 0.5];

const CALL_SCRIPTS: readonly CallScript[] = [
  // The report's calls (section 2): live seconds and full-quality frame cost as measured.
  { name: 'cb1d259d bot 45 ms, 530 s live', seed: 1, preLiveMs: 30_000, liveMs: 530_000, levelCost: bot(45), jitter: 0.15, spikeP: 0.01, preLiveExtraMs: 20, speech: 'sentences' },
  { name: 'eeb8272d bot 42 ms, 388 s live', seed: 2, preLiveMs: 25_000, liveMs: 388_000, levelCost: bot(42), jitter: 0.12, spikeP: 0.005, speech: 'sentences' },
  { name: 'f257c149 bot 53 ms, 170 s live', seed: 3, preLiveMs: 35_000, liveMs: 170_000, levelCost: bot(53), jitter: 0.2, spikeP: 0.02, preLiveExtraMs: 30, speech: 'sentences' },
  { name: 'ec72654c bot 27 ms, 22 s live', seed: 4, preLiveMs: 20_000, liveMs: 22_000, levelCost: bot(27), jitter: 0.1, speech: 'sentences' },
  { name: '7b0e77b4 bot 82 ms, 398 s live', seed: 5, preLiveMs: 40_000, liveMs: 398_000, levelCost: bot(82), jitter: 0.2, spikeP: 0.02, preLiveExtraMs: 40, speech: 'sentences' },
  // Laptops: never over budget.
  { name: 'laptop 13-15 ms, 10 min', seed: 6, preLiveMs: 15_000, liveMs: 600_000, levelCost: LAPTOP, jitter: 0.07, speech: 'sentences' },
  { name: 'laptop with GC spikes', seed: 7, preLiveMs: 10_000, liveMs: 300_000, levelCost: LAPTOP, jitter: 0.07, spikeP: 0.03, spikeMs: 60, speech: 'random' },
  { name: 'laptop, speech never stops', seed: 8, preLiveMs: 10_000, liveMs: 300_000, levelCost: LAPTOP, jitter: 0.07, speech: 'always' },
  { name: 'laptop, speech flickers every frame', seed: 9, preLiveMs: 10_000, liveMs: 300_000, levelCost: LAPTOP, jitter: 0.07, speech: 'flicker' },
  { name: 'laptop, speaking undefined', seed: 10, preLiveMs: 10_000, liveMs: 300_000, levelCost: LAPTOP, jitter: 0.07, speech: 'undefined' },
  // A slow start that recovers: the climb path, failed climbs, the climb limit.
  { name: 'bot 60 ms for 90 s live, then laptop-fast', seed: 11, preLiveMs: 20_000, liveMs: 600_000, levelCost: LAPTOP, jitter: 0.08, bursts: [[0, 90_000, 4.2]], speech: 'sentences' },
  { name: 'margin: level 0 at 24-27 ms (fails climbs)', seed: 12, preLiveMs: 20_000, liveMs: 900_000, levelCost: [26, 13, 9, 6, 0.6], jitter: 0.08, spikeP: 0.01, speech: 'random' },
  { name: 'margin: level 1 at 26 ms, level 2 healthy', seed: 13, preLiveMs: 20_000, liveMs: 900_000, levelCost: [40, 26, 12, 6, 0.6], jitter: 0.06, speech: 'none' },
  { name: 'cannot draw at all: level 3 at 30 ms', seed: 14, preLiveMs: 20_000, liveMs: 600_000, levelCost: [90, 70, 50, 30, 0.6], jitter: 0.1, speech: 'sentences' },
  // The interval rule: cheap frames, starved rAF.
  { name: 'starved rAF 180 ms for 60 s', seed: 15, preLiveMs: 20_000, liveMs: 400_000, levelCost: LAPTOP, jitter: 0.05, slowRaf: [[30_000, 90_000, 180]], speech: 'sentences' },
  // Gaps (a hidden tab, a stall) and breaks in the live run.
  { name: 'gaps of 5 s and 30 s', seed: 16, preLiveMs: 15_000, liveMs: 400_000, levelCost: bot(45), jitter: 0.12, gaps: [[25_000, 5_000], [120_000, 30_000], [300_000, 2_000]], speech: 'sentences' },
  { name: 'live breaks during settling and later', seed: 17, preLiveMs: 15_000, liveMs: 400_000, levelCost: bot(50), jitter: 0.12, breaks: [[10_000, 14_000], [200_000, 230_000]], speech: 'sentences' },
  { name: 'junk costs (NaN, -1, Infinity)', seed: 18, preLiveMs: 15_000, liveMs: 300_000, levelCost: bot(45), jitter: 0.12, junkP: 0.03, speech: 'random' },
  // Never live (a page that never sees the interview start).
  { name: 'never live, heavy', seed: 19, preLiveMs: 120_000, liveMs: 0, levelCost: bot(70), jitter: 0.1, speech: 'none' },
  { name: 'never live, light', seed: 20, preLiveMs: 120_000, liveMs: 0, levelCost: LAPTOP, jitter: 0.1, speech: 'none' },
  // Bursts while live on a fast machine: drop then climb back.
  { name: 'laptop with two 10 s bursts', seed: 21, preLiveMs: 10_000, liveMs: 500_000, levelCost: LAPTOP, jitter: 0.07, bursts: [[60_000, 70_000, 3], [250_000, 262_000, 4]], speech: 'sentences' },
  { name: 'bot 42 ms, speech never stops', seed: 22, preLiveMs: 25_000, liveMs: 388_000, levelCost: bot(42), jitter: 0.12, speech: 'always' },
  { name: 'bot 82 ms, speech flickers', seed: 23, preLiveMs: 25_000, liveMs: 300_000, levelCost: bot(82), jitter: 0.12, speech: 'flicker' },
  { name: 'mid machine 20 ms full, 18 min', seed: 24, preLiveMs: 30_000, liveMs: 1_080_000, levelCost: [20, 16, 12, 6, 0.6], jitter: 0.25, spikeP: 0.02, spikeMs: 80, speech: 'sentences' },
];

/**
 * origin/main (8564ffc1) `glow-governor.ts`, `stepR1GlowGovernor(state, frame)` from
 * `R1_GLOW_GOVERNOR_START`, recorded with the scripts above: frames, the hash of every state, and
 * where the call ended.
 */
const MAIN_TRACES: Record<string, { frames: number; hash: string; level: number; drops: number; climbs: number; ceiling: number }> = {
  'cb1d259d bot 45 ms, 530 s live': { frames: 8377, hash: '421eba7a', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'eeb8272d bot 42 ms, 388 s live': { frames: 6194, hash: '354ea226', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'f257c149 bot 53 ms, 170 s live': { frames: 2944, hash: '362c5a45', level: 3, drops: 3, climbs: 0, ceiling: 0 },
  'ec72654c bot 27 ms, 22 s live': { frames: 630, hash: 'faf14a11', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  '7b0e77b4 bot 82 ms, 398 s live': { frames: 6208, hash: 'fe89dff2', level: 3, drops: 3, climbs: 0, ceiling: 0 },
  'laptop 13-15 ms, 10 min': { frames: 9228, hash: '7ea2e7f0', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'laptop with GC spikes': { frames: 4628, hash: '441184cb', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'laptop, speech never stops': { frames: 4650, hash: '85501ee3', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'laptop, speech flickers every frame': { frames: 4648, hash: '78aa2eed', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'laptop, speaking undefined': { frames: 4650, hash: 'c276e2b0', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'bot 60 ms for 90 s live, then laptop-fast': { frames: 9300, hash: 'ff299de8', level: 0, drops: 3, climbs: 3, ceiling: 0 },
  'margin: level 0 at 24-27 ms (fails climbs)': { frames: 13802, hash: 'da2304ce', level: 1, drops: 3, climbs: 2, ceiling: 1 },
  'margin: level 1 at 26 ms, level 2 healthy': { frames: 13800, hash: '8d0eb1b6', level: 2, drops: 4, climbs: 2, ceiling: 2 },
  'cannot draw at all: level 3 at 30 ms': { frames: 9113, hash: '6bb8e07e', level: 4, drops: 6, climbs: 2, ceiling: 4 },
  'starved rAF 180 ms for 60 s': { frames: 5733, hash: '55e56dc1', level: 0, drops: 4, climbs: 4, ceiling: 0 },
  'gaps of 5 s and 30 s': { frames: 5670, hash: 'f8c6d1fc', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'live breaks during settling and later': { frames: 6227, hash: '0a996866', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'junk costs (NaN, -1, Infinity)': { frames: 4726, hash: '7e53ea79', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'never live, heavy': { frames: 1620, hash: 'b0736696', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'never live, light': { frames: 1802, hash: 'd97eb920', level: 0, drops: 0, climbs: 0, ceiling: 0 },
  'laptop with two 10 s bursts': { frames: 7651, hash: '0ecbb211', level: 0, drops: 5, climbs: 5, ceiling: 0 },
  'bot 42 ms, speech never stops': { frames: 6195, hash: '384aca2f', level: 3, drops: 6, climbs: 3, ceiling: 0 },
  'bot 82 ms, speech flickers': { frames: 4715, hash: '986b5cb9', level: 3, drops: 5, climbs: 2, ceiling: 3 },
  'mid machine 20 ms full, 18 min': { frames: 16465, hash: 'a4cfdc81', level: 0, drops: 0, climbs: 0, ceiling: 0 },
};

/** Every way a caller can spell "the default" (or hand over junk that must read as it). */
const DEFAULT_SPELLINGS: ReadonlyArray<readonly [string, () => Readonly<R1GlowGovernor>, (s: R1GlowGovernor, f: ScriptFrame) => R1GlowGovernor]> = [
  ['START, no tuning argument', () => R1_GLOW_GOVERNOR_START, (s, f) => stepR1GlowGovernor(s, f)],
  ['start(), the default tuning', () => r1GlowGovernorStart(), (s, f) => stepR1GlowGovernor(s, f, R1_GLOW_TUNING_DEFAULT)],
  ['an explicit hold with no limit', () => r1GlowGovernorStart({ mode: 'hold', maxQuality: null }), (s, f) => stepR1GlowGovernor(s, f, { mode: 'hold', maxQuality: null })],
  ['null', () => r1GlowGovernorStart(null), (s, f) => stepR1GlowGovernor(s, f, null as unknown as R1GlowTuning)],
];
const JUNK_TUNINGS: readonly unknown[] = [
  { mode: 'GENTLE', maxQuality: 0 },
  { mode: 'gentle ', maxQuality: 5 },
  { mode: 'hold', maxQuality: '2' },
  { mode: 'hold', maxQuality: Number.NaN },
  { mode: 'hold', maxQuality: 2.5 },
  { mode: 'hold', maxQuality: -1 },
  { mode: 'hold', maxQuality: Number.POSITIVE_INFINITY },
  {},
  { mode: ['gentle'] },
];

describe('hold with no limit is origin/main, frame for frame', () => {
  it('covers the report\'s five calls with audio and at least 20 scripts', () => {
    expect(CALL_SCRIPTS.length).toBeGreaterThanOrEqual(20);
    expect(Object.keys(MAIN_TRACES)).toEqual(CALL_SCRIPTS.map((s) => s.name));
  });

  it.each(CALL_SCRIPTS.map((script, index) => [script.name, index] as const))('%s', (_name, index) => {
    const script = CALL_SCRIPTS[index]!;
    const main = MAIN_TRACES[script.name]!;
    const spellings = [
      ...DEFAULT_SPELLINGS,
      // One junk tuning per script, rotating, so every junk value meets several scripts.
      ...[0, 1].map((k) => {
        const junk = JUNK_TUNINGS[(index * 2 + k) % JUNK_TUNINGS.length] as R1GlowTuning;
        return [`junk ${JSON.stringify(junk)}`, () => r1GlowGovernorStart(junk), (s: R1GlowGovernor, f: ScriptFrame) => stepR1GlowGovernor(s, f, junk)] as const;
      }),
    ];
    for (const [label, start, step] of spellings) {
      const states = runScript(script, start() as R1GlowGovernor, step);
      const last = states[states.length - 1]!;
      expect({ frames: states.length, hash: traceHash(states), level: last.level, drops: last.drops, climbs: last.climbs, ceiling: last.ceiling }, label).toEqual(main);
    }
  }, 60_000);

  it('the default start is the very object today\'s engine started from', () => {
    expect(r1GlowGovernorStart()).toBe(R1_GLOW_GOVERNOR_START);
    expect(r1GlowGovernorStart(R1_GLOW_TUNING_DEFAULT)).toBe(R1_GLOW_GOVERNOR_START);
    expect(r1GlowGovernorStart({ mode: 'hold', maxQuality: null })).toBe(R1_GLOW_GOVERNOR_START);
    for (const junk of JUNK_TUNINGS) expect(r1GlowGovernorStart(junk as R1GlowTuning), JSON.stringify(junk)).toBe(R1_GLOW_GOVERNOR_START);
    expect(R1_GLOW_TUNING_DEFAULT).toEqual({ mode: 'hold', maxQuality: null });
  });

  it('hold reads nothing from `speaking`: true, false, absent and junk give the same state', () => {
    for (const script of CALL_SCRIPTS.slice(0, 6)) {
      const plain = runScript(script, R1_GLOW_GOVERNOR_START as R1GlowGovernor, (s, f) => stepR1GlowGovernor(s, { cost: f.cost, now: f.now, interval: f.interval, live: f.live }));
      for (const speaking of [true, false, 'yes', 1] as unknown[]) {
        const spoken = runScript(script, R1_GLOW_GOVERNOR_START as R1GlowGovernor, (s, f) =>
          stepR1GlowGovernor(s, { cost: f.cost, now: f.now, interval: f.interval, live: f.live, speaking: speaking as boolean }));
        expect(traceHash(spoken), `${script.name} speaking ${String(speaking)}`).toBe(traceHash(plain));
      }
    }
  }, 60_000);
});

// ---- Gentle and the limit: properties over every script ----

const MODES = ['hold', 'gentle'] as const;
const LIMITS = [null, 1, 2, 3, 4] as const;

describe('every script, both modes, every limit', () => {
  it.each(CALL_SCRIPTS.map((script, index) => [script.name, index] as const))('%s', (_name, index) => {
    const script = CALL_SCRIPTS[index]!;
    for (const mode of MODES) {
      for (const max of LIMITS) {
        const tuning: R1GlowTuning = { mode, maxQuality: max };
        const limit = max ?? 0;
        const tag = `${mode}/${String(max)}`;
        const startLevel = Math.max(mode === 'gentle' ? 3 : 0, limit);
        const start = r1GlowGovernorStart(tuning);
        expect([start.level, start.ceiling], tag).toEqual([startLevel, limit]);
        const faults: string[] = [];
        let lastChangeAt: number | null = null;
        runScript(script, start as R1GlowGovernor, (s, f) => {
          const next = stepR1GlowGovernor(s, f, tuning);
          if (!Number.isInteger(next.level) || next.level < 0 || next.level > 4) faults.push(`level ${next.level}`);
          if (Math.abs(next.level - s.level) > 1) faults.push(`jump ${s.level}->${next.level} at ${f.now}`);
          if (next.level < limit) faults.push(`level ${next.level} above the limit ${limit} at ${f.now}`);
          if (next.ceiling < limit) faults.push(`ceiling ${next.ceiling} under the limit ${limit}`);
          if (next.settledAt === null && next.level !== startLevel) faults.push(`level ${next.level} while settling at ${f.now}`);
          // What a report row can tell an operator: the start level (so the mode) is quality - drops + climbs.
          if (next.level - next.drops + next.climbs !== startLevel) faults.push(`start level not recoverable at ${f.now}`);
          if (next.level < s.level) {
            const since = Math.max(lastChangeAt ?? Number.NEGATIVE_INFINITY, s.settledAt ?? Number.POSITIVE_INFINITY);
            if (f.now - since < 30_000) faults.push(`climb ${Math.round(f.now - since)} ms after the last change`);
            if (mode === 'gentle' && f.speaking === true) faults.push(`gentle climbed while she speaks at ${f.now}`);
            if (next.climbs > 6) faults.push(`climb number ${next.climbs}`);
          }
          // Gentle is hold from the same state, except a climb held back while she speaks.
          if (mode === 'gentle') {
            const asHold = stepR1GlowGovernor(s, f, { mode: 'hold', maxQuality: max });
            const same = JSON.stringify(asHold) === JSON.stringify(next);
            const heldBack = f.speaking === true && asHold.level === s.level - 1 && next.level === s.level;
            if (!same && !heldBack) faults.push(`gentle differs from hold at ${f.now}`);
          }
          if (next.level !== s.level) lastChangeAt = f.now;
          return next;
        });
        expect(faults.slice(0, 5), tag).toEqual([]);
      }
    }
  }, 60_000);
});

// ---- Gentle, step by step ----

const GENTLE: R1GlowTuning = { mode: 'gentle', maxQuality: null };
const HOLD: R1GlowTuning = { mode: 'hold', maxQuality: null };

/** A scripted clock: one frame every 66.7 ms; the engine's interval rule (null after a change). */
function clock(tuning: R1GlowTuning, start: Readonly<R1GlowGovernor> = r1GlowGovernorStart(tuning)) {
  let state = start as R1GlowGovernor;
  let now = 0;
  let previousDone: number | null = null;
  const changes: { at: number; from: number; to: number; speaking: boolean | undefined }[] = [];
  return {
    get state() { return state; },
    get now() { return now; },
    changes,
    /** A gap of `ms` with no frame at all (a hidden tab, a stall): the next frame comes that much later. */
    skip(ms: number) {
      now += ms;
      return this;
    },
    /** `ms` of frames; `frame(level, now)` gives the cost, live and speaking of each. */
    run(ms: number, frame: (level: number, now: number, index: number) => { cost: number; live?: boolean; speaking?: boolean | undefined }) {
      const until = now + ms;
      let index = 0;
      while (now < until) {
        now += FRAME_MS;
        const f = frame(state.level, now, index);
        const input: ScriptFrame = {
          cost: f.cost,
          now,
          interval: previousDone === null ? null : now - previousDone,
          live: f.live ?? true,
          ...('speaking' in f ? { speaking: f.speaking } : {}),
        };
        const next = stepR1GlowGovernor(state, input, tuning);
        if (next.level !== state.level) changes.push({ at: now, from: state.level, to: next.level, speaking: f.speaking });
        previousDone = next.level === state.level ? now : null;
        state = next;
        index += 1;
      }
      return this;
    },
  };
}
const laptopCost = (level: number) => LAPTOP[level]!;

describe('gentle', () => {
  it('starts at level 3 (report fix 2), not full quality, with no limit', () => {
    const start = r1GlowGovernorStart(GENTLE);
    expect(start.level).toBe(3);
    expect(start.ceiling).toBe(0);
    expect(start).not.toBe(R1_GLOW_GOVERNOR_START);
    expect({ ...start, level: 0 }).toEqual({ ...R1_GLOW_GOVERNOR_START });
  });

  it('holds level 3 through the whole settling window on a perfect machine, then waits 30 s more', () => {
    const c = clock(GENTLE).run(45_000, () => ({ cost: 2, live: false, speaking: false }));
    expect(c.state.level).toBe(3);
    c.run(19_900, () => ({ cost: 2, speaking: false }));
    expect(c.state.settledAt).toBeNull();
    expect(c.changes).toEqual([]);
    c.run(200, () => ({ cost: 2, speaking: false }));
    const settledAt = c.state.settledAt!;
    expect(settledAt).not.toBeNull();
    c.run(29_500, () => ({ cost: 2, speaking: false }));
    expect(c.state.level).toBe(3);
    c.run(1_000, () => ({ cost: 2, speaking: false }));
    expect(c.changes).toHaveLength(1);
    expect(c.changes[0]).toMatchObject({ from: 3, to: 2 });
    expect(c.changes[0]!.at - settledAt).toBeGreaterThanOrEqual(30_000);
  });

  it('climbs one level per 30 s of headroom to full quality on a laptop when she is quiet', () => {
    const c = clock(GENTLE).run(10 * 60_000, (level) => ({ cost: laptopCost(level), speaking: false }));
    expect(c.changes.map((x) => [x.from, x.to])).toEqual([[3, 2], [2, 1], [1, 0]]);
    for (let i = 1; i < c.changes.length; i += 1) expect(c.changes[i]!.at - c.changes[i - 1]!.at).toBeGreaterThanOrEqual(30_000);
    expect(c.state.drops).toBe(0);
    expect(c.state.climbs).toBe(3);
  });

  it('never climbs while she speaks without a pause, then climbs on the first quiet frame', () => {
    const c = clock(GENTLE).run(15 * 60_000, (level) => ({ cost: laptopCost(level), speaking: true }));
    expect(c.state.level).toBe(3);
    expect(c.changes).toEqual([]);
    c.run(FRAME_MS, (level) => ({ cost: laptopCost(level), speaking: false }));
    expect(c.changes).toEqual([expect.objectContaining({ from: 3, to: 2, speaking: false })]);
  });

  it('speech that flickers every frame: every climb lands on a quiet frame, and it still gets there', () => {
    const c = clock(GENTLE).run(10 * 60_000, (level, _now, index) => ({ cost: laptopCost(level), speaking: index % 2 === 0 }));
    expect(c.changes.length).toBe(3);
    for (const change of c.changes) expect(change.speaking).toBe(false);
    expect(c.state.level).toBe(0);
  });

  it('`speaking` absent reads as not speaking (the engine always sends a boolean)', () => {
    const absent = clock(GENTLE).run(10 * 60_000, (level) => ({ cost: laptopCost(level) }));
    const quiet = clock(GENTLE).run(10 * 60_000, (level) => ({ cost: laptopCost(level), speaking: false }));
    expect(absent.state.level).toBe(0);
    expect(traceHash([absent.state])).toBe(traceHash([quiet.state]));
  });

  it('still steps down at once by the usual rule, speaking or not, on the same frame as hold', () => {
    for (const speaking of [true, false]) {
      // Both from gentle's start, same frames: settled at level 3 (no climb is possible yet), then a
      // sustained 30 ms, over the 25 ms budget.
      const g = clock(GENTLE).run(25_000, () => ({ cost: 5, speaking }));
      const h = clock(HOLD, r1GlowGovernorStart(GENTLE)).run(25_000, () => ({ cost: 5, speaking }));
      expect(g.state.settledAt).not.toBeNull();
      expect(g.changes).toEqual([]);
      g.run(5_000, () => ({ cost: 30, speaking }));
      h.run(5_000, () => ({ cost: 30, speaking }));
      expect(g.changes).toEqual(h.changes);
      expect(g.changes[0]).toMatchObject({ from: 3, to: 4 });
      expect(g.changes[0]!.at - 25_000).toBeLessThan(2_000 + 2_000);
    }
  });

  it('a bot at 45 ms full quality: two short failed tries at level 2, then level 3 is the ceiling; never level 0 or 1', () => {
    const c = clock(GENTLE).run(15 * 60_000, (level) => ({ cost: bot(45)[level]!, speaking: false }));
    const upTo2 = c.changes.filter((x) => x.to === 2);
    expect(upTo2.length).toBe(2);
    expect(c.state.failures[2]).toBe(2);
    expect(c.state.ceiling).toBe(3);
    expect(c.state.level).toBe(3);
    expect(Math.min(...c.changes.map((x) => x.to), 3)).toBe(2);
    // The second try waits at least 60 s after the first failed one stepped down.
    const firstFailure = c.changes.find((x) => x.from === 2 && x.to === 3)!;
    expect(upTo2[1]!.at - firstFailure.at).toBeGreaterThanOrEqual(60_000);
    expect(c.state.climbs).toBeLessThanOrEqual(6);
  });

  it('a bot at 82 ms: in the first minute live it never draws full quality (hold does, for 20 s)', () => {
    const firstMinute = (tuning: R1GlowTuning) => {
      const c = clock(tuning).run(60_000, (level) => ({ cost: bot(82)[level]!, speaking: true }));
      return c;
    };
    const g = firstMinute(GENTLE);
    const h = firstMinute(HOLD);
    expect(g.state.levelMs[0]).toBe(0);
    expect(h.state.levelMs[0]).toBeGreaterThanOrEqual(20_000);
  });
});

describe('the limit (R1_MEET_TILE_MAX_QUALITY)', () => {
  it.each(MODES)('%s: 4 is the static orb on every frame, even on a perfect machine', (mode) => {
    const c = clock({ mode, maxQuality: 4 });
    expect(c.state.level).toBe(4);
    c.run(20 * 60_000, () => ({ cost: 0.1, speaking: false }));
    expect(c.changes).toEqual([]);
    expect(c.state.level).toBe(4);
    expect(c.state.ceiling).toBe(4);
  });

  it.each(MODES.flatMap((mode) => [1, 2, 3].map((max) => [mode, max] as const)))('%s, %i: starts no better than the limit and never climbs above it', (mode, max) => {
    const c = clock({ mode, maxQuality: max });
    expect(c.state.level).toBe(Math.max(mode === 'gentle' ? 3 : 0, max));
    c.run(20 * 60_000, (level) => ({ cost: laptopCost(level), speaking: false }));
    expect(c.state.level).toBe(max);
    for (const change of c.changes) expect(change.to).toBeGreaterThanOrEqual(max);
  });

  it('0 and junk are no limit: hold starts as today, gentle at 3 with no ceiling', () => {
    for (const junk of [0, 5, -1, 2.5, Number.NaN, '3', null, undefined, Number.POSITIVE_INFINITY]) {
      expect(r1GlowGovernorStart({ mode: 'hold', maxQuality: junk as number })).toBe(R1_GLOW_GOVERNOR_START);
      const gentle = r1GlowGovernorStart({ mode: 'gentle', maxQuality: junk as number });
      expect([gentle.level, gentle.ceiling], String(junk)).toEqual([3, 0]);
    }
  });

  it('a limit survives a 60 s gap (a hidden tab) and a break in the live run', () => {
    for (const mode of MODES) {
      const c = clock({ mode, maxQuality: 2 })
        .run(3 * 60_000, (level) => ({ cost: laptopCost(level), speaking: false }))
        .skip(60_000)
        .run(30_000, (level) => ({ cost: laptopCost(level), live: false, speaking: false }))
        .run(FRAME_MS * 3, () => ({ cost: Number.NaN }))
        .skip(5_000)
        .run(10 * 60_000, (level) => ({ cost: laptopCost(level), speaking: false }));
      expect(c.state.level, mode).toBe(2);
      expect(c.state.ceiling, mode).toBe(2);
      for (const change of c.changes) expect(change.to, mode).toBeGreaterThanOrEqual(2);
    }
  });
});
