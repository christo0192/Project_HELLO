import { describe, expect, it } from 'vitest';
import type { R1AgentState } from './r1-agent';
import {
  R1_MEET_AUDIBLE_LEVEL,
  R1_MEET_CANDIDATE_ATTACK_MS,
  R1_MEET_CANDIDATE_HOLD_MS,
  R1_MEET_CANDIDATE_LEVEL,
  R1_MEET_SPEAKING_HOLD_MS,
  R1_MEET_VOICE_START,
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

describe('speaking is the sound itself', () => {
  it('starts on the first audible frame (well under 120 ms)', () => {
    const out = run([{ agent: 0 }, { agent: LOUD, state: 'listening' }]);
    expect(out[0].mode).toBe('listening');
    expect(out[1].mode).toBe('speaking');
    expect(out[1].now - out[0].now).toBeLessThan(120);
    expect(out[1].voice).toBe(LOUD);
  });

  it('holds across the gaps between syllables, and ends within half a second of silence', () => {
    const out = run([
      ...frames(5, { agent: LOUD, state: 'speaking' }),
      // a 300 ms gap inside a word run
      ...frames(4, { agent: QUIET, state: 'speaking' }),
      ...frames(3, { agent: LOUD, state: 'speaking' }),
      // then silence for a second
      ...frames(15, { agent: 0, state: 'speaking' }),
    ]);
    expect(modes(out.slice(0, 12)).every((mode) => mode === 'speaking')).toBe(true);
    const lastLoud = out[11].now;
    const firstNotSpeaking = out.find((frame, index) => index > 11 && !frame.speaking);
    expect(firstNotSpeaking).toBeDefined();
    expect(firstNotSpeaking!.now - lastLoud).toBeGreaterThan(R1_MEET_SPEAKING_HOLD_MS);
    expect(firstNotSpeaking!.now - lastLoud).toBeLessThanOrEqual(500);
  });

  it('flapping levels (loud, quiet, loud, ...) stay one steady speaking stretch', () => {
    const flap = Array.from({ length: 30 }, (_, index) => ({
      agent: index % 2 === 0 ? LOUD : 0,
      state: 'speaking' as const,
    }));
    const out = run(flap);
    expect(new Set(modes(out))).toEqual(new Set(['speaking']));
  });

  it('a stale "speaking" attribute over silence is NOT speaking, and shows no word', () => {
    const out = run(frames(10, { agent: 0, state: 'speaking' }));
    expect(out.every((frame) => !frame.speaking)).toBe(true);
    expect(new Set(modes(out))).toEqual(new Set(['idle']));
    expect(out.every((frame) => frame.voice === 0)).toBe(true);
  });

  it('audible audio under a stale "listening" or "thinking" attribute IS speaking', () => {
    for (const state of ['listening', 'thinking', 'initializing', null] as const) {
      const out = run([{ agent: LOUD, state }]);
      expect(out[0].mode, String(state)).toBe('speaking');
    }
  });

  it('a level just under the threshold is silence; at the threshold it is sound', () => {
    expect(run([{ agent: R1_MEET_AUDIBLE_LEVEL - 0.001 }])[0].speaking).toBe(false);
    expect(run([{ agent: R1_MEET_AUDIBLE_LEVEL }])[0].speaking).toBe(true);
  });

  it('treats NaN, negative and infinite levels as silence without throwing', () => {
    const out = run([{ agent: Number.NaN }, { agent: -3 }, { agent: Number.POSITIVE_INFINITY }]);
    expect(out.map((frame) => frame.speaking)).toEqual([false, false, false]);
  });
});

describe('thinking is only ever the attribute', () => {
  it('shows thinking while the attribute says so and she is silent', () => {
    expect(modes(run(frames(3, { state: 'thinking' })))).toEqual(['thinking', 'thinking', 'thinking']);
  });

  it('never shows thinking without the attribute, however long the silence after a turn', () => {
    const out = run([
      ...frames(5, { agent: LOUD, state: null }),
      ...frames(60, { agent: 0, candidate: 0, state: null }),
    ]);
    expect(modes(out)).not.toContain('thinking');
    expect(modes(out)).not.toContain('listening');
    expect(out[out.length - 1].mode).toBe('idle');
  });

  it('gives way to speaking the moment she is audible, even if the attribute still says thinking', () => {
    const out = run([...frames(3, { state: 'thinking' }), { agent: LOUD, state: 'thinking' }]);
    expect(modes(out)).toEqual(['thinking', 'thinking', 'thinking', 'speaking']);
  });

  it('does not show thinking while her last words are still held', () => {
    const out = run([{ agent: LOUD, state: 'speaking' }, { agent: 0, state: 'thinking' }]);
    expect(out[1].mode).toBe('speaking');
  });
});

describe('listening and the ripple', () => {
  it('the word follows the attribute; the ripple moves only with real meeting audio', () => {
    const silent = run(frames(5, { state: 'listening', candidate: 0 }));
    expect(new Set(modes(silent))).toEqual(new Set(['listening']));
    expect(silent.every((frame) => frame.ripple === 0)).toBe(true);
    const talking = run(frames(5, { state: 'listening', candidate: 0.8 }));
    expect(talking.every((frame) => frame.ripple > 0)).toBe(true);
  });

  it('room tone below the floor does not move the ripple', () => {
    expect(run([{ state: 'listening', candidate: 0.25 }])[0].ripple).toBe(0);
  });

  it('no ripple while she speaks or thinks', () => {
    expect(run([{ agent: LOUD, candidate: 0.9 }])[0].ripple).toBe(0);
    expect(run([{ state: 'thinking', candidate: 0.9 }])[0].ripple).toBe(0);
  });
});

describe('the meeting side talking (for the caption)', () => {
  it('needs a sustained sound, not a click', () => {
    const click = run([{ candidate: 0.9 }, ...frames(8, { candidate: 0 })]);
    expect(click.some((frame) => frame.candidateActive)).toBe(false);
    const talk = run(frames(6, { candidate: 0.9 }));
    const first = talk.find((frame) => frame.candidateActive);
    expect(first).toBeDefined();
    expect(first!.now).toBeGreaterThanOrEqual(R1_MEET_CANDIDATE_ATTACK_MS);
    expect(first!.now).toBeLessThan(R1_MEET_CANDIDATE_ATTACK_MS + FRAME_MS + 1);
  });

  it('holds over short gaps and lets go after the hold', () => {
    const out = run([
      ...frames(5, { candidate: 0.9 }),
      ...frames(2, { candidate: 0 }),
      ...frames(2, { candidate: 0.9 }),
      ...frames(10, { candidate: 0 }),
    ]);
    expect(out.slice(3, 9).every((frame) => frame.candidateActive)).toBe(true);
    const lastLoud = out[8].now;
    const off = out.find((frame, index) => index > 8 && !frame.candidateActive)!;
    expect(off.now - lastLoud).toBeGreaterThan(R1_MEET_CANDIDATE_HOLD_MS);
    expect(off.now - lastLoud).toBeLessThan(R1_MEET_CANDIDATE_HOLD_MS + FRAME_MS + 1);
  });

  it('a level just under the threshold never counts', () => {
    expect(run(frames(10, { candidate: R1_MEET_CANDIDATE_LEVEL - 0.01 })).some((f) => f.candidateActive)).toBe(false);
  });

  it('a barge-in: she stops, the candidate talks, the mode leaves speaking within the hold', () => {
    const out = run([
      ...frames(6, { agent: LOUD, state: 'speaking' }),
      ...frames(10, { agent: 0, candidate: 0.9, state: 'listening' }),
    ]);
    const lastLoud = out[5].now;
    const listening = out.find((frame, index) => index > 5 && frame.mode === 'listening')!;
    expect(listening.now - lastLoud).toBeLessThanOrEqual(500);
    expect(out[out.length - 1].candidateActive).toBe(true);
  });
});

describe('outside a live interview', () => {
  it('is off: no word, no speech animation, whatever the signals say', () => {
    const out = run([
      { live: false, agent: LOUD, candidate: 0.9, state: 'speaking' },
      { live: false, state: 'thinking' },
    ]);
    for (const frame of out) {
      expect(frame).toMatchObject({ mode: 'off', speaking: false, candidateActive: false, voice: 0, ripple: 0 });
    }
  });

  it('forgets the holds when the interview stops, so nothing carries into the next live frame', () => {
    const out = run([{ agent: LOUD }, { live: false }, { agent: 0, state: null }]);
    expect(out[2].mode).toBe('idle');
  });

  it('a clock that runs backwards does not extend a hold', () => {
    const first = stepR1MeetVoice(R1_MEET_VOICE_START, {
      now: 10_000, live: true, agentLevel: LOUD, candidateLevel: 0, agentState: null,
    });
    const back = stepR1MeetVoice(first.tracker, {
      now: 5_000, live: true, agentLevel: 0, candidateLevel: 0, agentState: null,
    });
    expect(back.frame.speaking).toBe(false);
  });
});
