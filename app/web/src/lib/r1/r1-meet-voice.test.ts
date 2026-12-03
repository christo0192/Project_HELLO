import { describe, expect, it } from 'vitest';
import type { R1AgentState } from './r1-agent';
import {
  R1_MEET_AUDIBLE_LEVEL,
  R1_MEET_CANDIDATE_ATTACK_MS,
  R1_MEET_CANDIDATE_HOLD_MS,
  R1_MEET_CANDIDATE_LEVEL,
  R1_MEET_SPEAKING_BRIDGE_MS,
  R1_MEET_SPEAKING_HOLD_MS,
  R1_MEET_VOICE_START,
  R1_MEET_WORD_DWELL_MS,
  stepR1MeetVoice,
  type R1MeetVoiceFrame,
  type R1MeetVoiceInput,
  type R1MeetVoiceTracker,
} from './r1-meet-voice';

const FRAME_MS = 1000 / 15;
const LOUD = 0.7;
const QUIET = 0.05;

interface Sample {
  agent?: number;
  candidate?: number;
  state?: R1AgentState | null;
  live?: boolean;
}

/** Run frames at 15 fps from t=0, one sample per frame; returns every frame with its time. */
function run(samples: readonly Sample[], start: R1MeetVoiceTracker = R1_MEET_VOICE_START) {
  let tracker = start;
  return samples.map((sample, index) => {
    const now = index * FRAME_MS;
    const input: R1MeetVoiceInput = {
      now,
      live: sample.live ?? true,
      agentLevel: sample.agent ?? 0,
      candidateLevel: sample.candidate ?? 0,
      agentState: sample.state === undefined ? 'listening' : sample.state,
    };
    const step = stepR1MeetVoice(tracker, input);
    tracker = step.tracker;
    return { now, ...step.frame };
  });
}

const frames = (count: number, sample: Sample): Sample[] => Array.from({ length: count }, () => sample);
const modes = (list: readonly R1MeetVoiceFrame[]) => list.map((frame) => frame.mode);
/** Distinct runs of modes, in order (a blip shows up as an extra run). */
const runs = (list: readonly R1MeetVoiceFrame[]) =>
  modes(list).filter((mode, index, all) => index === 0 || all[index - 1] !== mode);

describe('the energy is the sound itself', () => {
  it('speaking starts on the first audible frame (well under 120 ms)', () => {
    const out = run([{ agent: 0 }, { agent: LOUD, state: 'listening' }]);
    expect(out[0].mode).not.toBe('speaking');
    expect(out[1].mode).toBe('speaking');
    expect(out[1].now - out[0].now).toBeLessThan(120);
    expect(out[1].voice).toBe(LOUD);
    expect(out[1].audible).toBe(true);
  });

  it('holds across syllable gaps, and with the attribute gone ends within half a second of silence', () => {
    const out = run([
      ...frames(5, { agent: LOUD, state: 'speaking' }),
      ...frames(4, { agent: QUIET, state: 'speaking' }),
      ...frames(3, { agent: LOUD, state: 'speaking' }),
      ...frames(15, { agent: 0, state: 'listening' }),
    ]);
    expect(modes(out.slice(0, 12)).every((mode) => mode === 'speaking')).toBe(true);
    const lastLoud = out[11].now;
    const firstNotSpeaking = out.find((frame, index) => index > 11 && !frame.speaking)!;
    expect(firstNotSpeaking.now - lastLoud).toBeGreaterThan(R1_MEET_SPEAKING_HOLD_MS);
    expect(firstNotSpeaking.now - lastLoud).toBeLessThanOrEqual(500);
  });

  it('flapping levels (loud, quiet, loud, ...) stay one steady speaking stretch', () => {
    const flap = Array.from({ length: 30 }, (_, index) => ({ agent: index % 2 === 0 ? LOUD : 0, state: 'speaking' as const }));
    expect(new Set(modes(run(flap)))).toEqual(new Set(['speaking']));
  });

  it('"speaking" with no sound at all is NOT speaking, and shows no word', () => {
    const out = run(frames(30, { agent: 0, state: 'speaking' }));
    expect(out.every((frame) => !frame.speaking && frame.voice === 0)).toBe(true);
    expect(new Set(modes(out))).toEqual(new Set(['idle']));
  });

  it('audible audio under a stale "listening", "thinking", "initializing" or no attribute IS speaking', () => {
    for (const state of ['listening', 'thinking', 'initializing', null] as const) {
      expect(run([{ agent: LOUD, state }])[0].mode, String(state)).toBe('speaking');
    }
  });

  it('a level just under the threshold is silence; at the threshold it is sound', () => {
    expect(run([{ agent: R1_MEET_AUDIBLE_LEVEL - 0.001 }])[0].audible).toBe(false);
    expect(run([{ agent: R1_MEET_AUDIBLE_LEVEL }])[0].speaking).toBe(true);
  });

  it('treats NaN, negative and infinite levels as silence without throwing', () => {
    const out = run([{ agent: Number.NaN }, { agent: -3 }, { agent: Number.POSITIVE_INFINITY }]);
    expect(out.map((frame) => frame.audible)).toEqual([false, false, false]);
  });
});

describe('the word bridges the pause between her sentences (F1)', () => {
  it('stays Speaking through a 1 s sentence gap while the attribute says speaking, with a calm orb', () => {
    const out = run([
      ...frames(6, { agent: LOUD, state: 'speaking' }),
      ...frames(15, { agent: 0, state: 'speaking' }), // a 1 s pause between two sentences
      ...frames(6, { agent: LOUD, state: 'speaking' }),
    ]);
    expect(runs(out)).toEqual(['speaking']);
    const gap = out.slice(12, 21);
    expect(gap.every((frame) => !frame.audible && frame.voice === 0)).toBe(true);
  });

  it('a stale attribute beyond the bridge ends the word', () => {
    const out = run([...frames(6, { agent: LOUD, state: 'speaking' }), ...frames(40, { agent: 0, state: 'speaking' })]);
    const lastLoud = out[5].now;
    const end = out.find((frame, index) => index > 5 && !frame.speaking)!;
    expect(end.now - lastLoud).toBeGreaterThan(R1_MEET_SPEAKING_BRIDGE_MS);
    expect(end.now - lastLoud).toBeLessThan(R1_MEET_SPEAKING_BRIDGE_MS + FRAME_MS + 1);
    expect(out[out.length - 1].mode).toBe('idle');
  });

  it('with no attribute there is no bridge: the 350 ms rule', () => {
    const out = run([...frames(6, { agent: LOUD, state: null }), ...frames(15, { agent: 0, state: null })]);
    const end = out.find((frame, index) => index > 5 && !frame.speaking)!;
    expect(end.now - out[5].now).toBeLessThanOrEqual(500);
  });

  it('the bridge never starts a turn: "speaking" before her first sound shows nothing', () => {
    const out = run([...frames(10, { agent: 0, state: 'thinking' }), ...frames(4, { agent: 0, state: 'speaking' })]);
    expect(out.slice(10).every((frame) => !frame.speaking)).toBe(true);
  });
});

describe('thinking is only ever the attribute, and the word dwells (F4)', () => {
  it('shows thinking once the attribute has held for the dwell, while she is silent', () => {
    const out = run(frames(8, { state: 'thinking' }));
    const first = out.find((frame) => frame.mode === 'thinking')!;
    expect(first.now).toBeGreaterThanOrEqual(R1_MEET_WORD_DWELL_MS);
    expect(first.now).toBeLessThan(R1_MEET_WORD_DWELL_MS + FRAME_MS + 1);
    expect(modes(out.slice(0, out.indexOf(first)))).toEqual(modes(out.slice(0, out.indexOf(first))).map(() => 'idle'));
  });

  it('a false end of turn (thinking for 200 ms) never blips Thinking', () => {
    const out = run([
      ...frames(6, { agent: LOUD, state: 'speaking' }),
      ...frames(8, { agent: 0, state: 'listening' }),
      ...frames(3, { agent: 0, state: 'thinking' }),
      ...frames(10, { agent: 0, state: 'listening' }),
    ]);
    expect(modes(out)).not.toContain('thinking');
  });

  it('a listening blip between two of her lines never shows Listening', () => {
    const out = run([
      ...frames(6, { agent: LOUD, state: 'speaking' }),
      ...frames(2, { agent: 0, state: 'listening' }),
      ...frames(6, { agent: LOUD, state: 'speaking' }),
    ]);
    expect(runs(out)).toEqual(['speaking']);
  });

  it('idle and listening do not strobe when the attribute flickers', () => {
    const flicker = Array.from({ length: 40 }, (_, index) => ({
      state: (index % 3 === 0 ? null : 'listening') as R1AgentState | null,
    }));
    const out = run(flicker);
    expect(runs(out).length).toBeLessThanOrEqual(2);
  });

  it('never shows thinking without the attribute, however long the silence after a turn', () => {
    const out = run([...frames(5, { agent: LOUD, state: null }), ...frames(60, { agent: 0, candidate: 0, state: null })]);
    expect(modes(out)).not.toContain('thinking');
    expect(modes(out)).not.toContain('listening');
    expect(out[out.length - 1].mode).toBe('idle');
  });

  it('gives way to speaking at once, even if the attribute still says thinking', () => {
    const out = run([...frames(8, { state: 'thinking' }), { agent: LOUD, state: 'thinking' }]);
    expect(out[7].mode).toBe('thinking');
    expect(out[8].mode).toBe('speaking');
  });

  it('does not show thinking while her last words are still held', () => {
    expect(run([{ agent: LOUD, state: 'speaking' }, { agent: 0, state: 'thinking' }])[1].mode).toBe('speaking');
  });
});

describe('listening and the ripple', () => {
  it('the word follows the attribute after the dwell; the ripple moves only with real meeting audio', () => {
    const silent = run(frames(8, { state: 'listening', candidate: 0 }));
    expect(silent[silent.length - 1].mode).toBe('listening');
    expect(silent.every((frame) => frame.ripple === 0)).toBe(true);
    const talking = run(frames(8, { state: 'listening', candidate: 0.8 }));
    expect(talking.every((frame) => frame.ripple > 0)).toBe(true);
  });

  it('room tone below the floor does not move the ripple', () => {
    expect(run([{ state: 'listening', candidate: 0.25 }])[0].ripple).toBe(0);
  });

  it('no ripple while she speaks or thinks', () => {
    expect(run([{ agent: LOUD, candidate: 0.9 }])[0].ripple).toBe(0);
    expect(run(frames(8, { state: 'thinking', candidate: 0.9 }))[7].ripple).toBe(0);
  });
});

describe('the meeting side talking', () => {
  it('needs a sustained sound, not a click', () => {
    const click = run([{ candidate: 0.9 }, ...frames(8, { candidate: 0 })]);
    expect(click.some((frame) => frame.candidateActive)).toBe(false);
    const talk = run(frames(6, { candidate: 0.9 }));
    const first = talk.find((frame) => frame.candidateActive)!;
    expect(first.now).toBeGreaterThanOrEqual(R1_MEET_CANDIDATE_ATTACK_MS);
    expect(first.now).toBeLessThan(R1_MEET_CANDIDATE_ATTACK_MS + FRAME_MS + 1);
  });

  it('holds over short gaps and lets go after the hold', () => {
    const out = run([
      ...frames(5, { candidate: 0.9 }),
      ...frames(2, { candidate: 0 }),
      ...frames(2, { candidate: 0.9 }),
      ...frames(10, { candidate: 0 }),
    ]);
    expect(out.slice(3, 9).every((frame) => frame.candidateActive)).toBe(true);
    const off = out.find((frame, index) => index > 8 && !frame.candidateActive)!;
    expect(off.now - out[8].now).toBeGreaterThan(R1_MEET_CANDIDATE_HOLD_MS);
    expect(off.now - out[8].now).toBeLessThan(R1_MEET_CANDIDATE_HOLD_MS + FRAME_MS + 1);
  });

  it('a level just under the threshold never counts', () => {
    expect(run(frames(10, { candidate: R1_MEET_CANDIDATE_LEVEL - 0.01 })).some((f) => f.candidateActive)).toBe(false);
  });

  it('a barge-in: she stops, the candidate talks: Speaking ends within half a second', () => {
    const out = run([...frames(6, { agent: LOUD, state: 'speaking' }), ...frames(14, { agent: 0, candidate: 0.9, state: 'listening' })]);
    const end = out.find((frame, index) => index > 5 && !frame.speaking)!;
    expect(end.now - out[5].now).toBeLessThanOrEqual(500);
    expect(out[out.length - 1].mode).toBe('listening');
    expect(out[out.length - 1].candidateActive).toBe(true);
  });
});

describe('outside a live interview', () => {
  it('is off: no word, no speech animation, whatever the signals say', () => {
    const out = run([{ live: false, agent: LOUD, candidate: 0.9, state: 'speaking' }, { live: false, state: 'thinking' }]);
    for (const frame of out) {
      expect(frame).toMatchObject({ mode: 'off', speaking: false, audible: false, candidateActive: false, voice: 0, ripple: 0 });
    }
  });

  it('forgets the holds and the bridge when the interview stops', () => {
    const out = run([{ agent: LOUD, state: 'speaking' }, { live: false }, { agent: 0, state: 'speaking' }]);
    expect(out[2].mode).toBe('idle');
  });

  it('a clock that runs backwards does not extend a hold', () => {
    const first = stepR1MeetVoice(R1_MEET_VOICE_START, { now: 10_000, live: true, agentLevel: LOUD, candidateLevel: 0, agentState: 'speaking' });
    const back = stepR1MeetVoice(first.tracker, { now: 5_000, live: true, agentLevel: 0, candidateLevel: 0, agentState: 'speaking' });
    expect(back.frame.speaking).toBe(false);
  });
});
