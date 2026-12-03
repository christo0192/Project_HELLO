/**
 * What the Meet glow tile may claim the interviewer is doing, decided from real signals only
 * (owner, 2026-12-03: "the speaking animation only pops up when the bot is speaking, and the
 * listening and thinking, everything pops up only when the bot is actually doing that").
 *
 * One pure step function, called once a frame with what was measured in that frame:
 *
 *   - SPEAKING is the sound itself: the interviewer's audio, measured on the track the page plays
 *     into the meeting, is above `R1_MEET_AUDIBLE_LEVEL`. It starts on the first audible frame (at
 *     15 frames a second that is at most one frame, ~67 ms, plus the meter's ~21 ms window), holds
 *     `R1_MEET_SPEAKING_HOLD_MS` across the gaps between syllables and words, and ends once the hold
 *     runs out (so within about 0.45 s of the audio stopping). The `lk.agent.state` attribute
 *     never decides it: "speaking" over silence is not speaking, and audible audio under a stale
 *     "listening" is speaking.
 *   - THINKING only while the attribute says `thinking` AND she is not audible. No attribute, no
 *     thinking: it is never inferred from timing.
 *   - LISTENING (the word) follows the attribute `listening` while she is not audible. The ripple
 *     is not decided here: it moves with the meeting audio's own level (`ripple`), so a silent
 *     meeting gives a calm orb whatever the attribute says.
 *   - Any other attribute value (`initializing`, `speaking` over silence, none at all) is IDLE: no
 *     word, a calm orb.
 *   - Outside a live interview the mode is OFF: no word and no speech animation at all.
 *
 * `candidateActive` is the meeting audio above `R1_MEET_CANDIDATE_LEVEL` for at least
 * `R1_MEET_CANDIDATE_ATTACK_MS` (a cough or a click is not a turn), held `R1_MEET_CANDIDATE_HOLD_MS`.
 * The caption uses it to clear at once on a barge-in (r1-meet-caption.ts).
 *
 * Levels are 0..1 on the meter's scale (r1-meet-levels.ts: -60 dBFS RMS is 0, -10 dBFS is 1).
 */

import type { R1AgentState } from './r1-agent';

/** Her audio is audible at or above this level (about -48 dBFS RMS; TTS silence is far below). */
export const R1_MEET_AUDIBLE_LEVEL = 0.24;
/** Speaking holds this long after the last audible frame, bridging syllables and short pauses. */
export const R1_MEET_SPEAKING_HOLD_MS = 360;
/** The meeting audio counts as someone talking at or above this level (about -40 dBFS RMS). */
export const R1_MEET_CANDIDATE_LEVEL = 0.4;
/** ...for at least this long without a gap longer than the hold. */
export const R1_MEET_CANDIDATE_ATTACK_MS = 150;
/** ...and stays "talking" this long after the last loud frame. */
export const R1_MEET_CANDIDATE_HOLD_MS = 300;
/** Below this the meeting is silent for the ripple: room tone does not move the orb. */
export const R1_MEET_RIPPLE_FLOOR = 0.3;

export type R1MeetVoiceMode = 'off' | 'idle' | 'speaking' | 'listening' | 'thinking';

export interface R1MeetVoiceInput {
  /** `performance.now()` of this frame, in milliseconds. */
  now: number;
  /** The interview is live (the bridge is in the room). */
  live: boolean;
  /** Her audio level as it is played into the meeting, 0..1. */
  agentLevel: number;
  /** The meeting audio's level (the candidate's side), 0..1. */
  candidateLevel: number;
  /** `lk.agent.state` from the interviewer participant, or null when it was never published. */
  agentState: R1AgentState | null;
}

export interface R1MeetVoiceTracker {
  lastAudibleAt: number | null;
  candidateSince: number | null;
  candidateLastAt: number | null;
}

export interface R1MeetVoiceFrame {
  mode: R1MeetVoiceMode;
  /** True exactly when `mode === 'speaking'`. */
  speaking: boolean;
  /** Someone on the meeting side is talking (sustained, held). */
  candidateActive: boolean;
  /** How loud she is right now, 0..1; 0 unless speaking. Drives the orb's swell. */
  voice: number;
  /** How much the meeting audio moves the ripple, 0..1; 0 unless she is silent and it is live. */
  ripple: number;
}

export const R1_MEET_VOICE_START: Readonly<R1MeetVoiceTracker> = Object.freeze({
  lastAudibleAt: null,
  candidateSince: null,
  candidateLastAt: null,
});

function level(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** One frame: the next tracker and what the tile may show. Pure; never throws on bad numbers. */
export function stepR1MeetVoice(
  previous: Readonly<R1MeetVoiceTracker>,
  input: R1MeetVoiceInput,
): { tracker: R1MeetVoiceTracker; frame: R1MeetVoiceFrame } {
  const now = Number.isFinite(input.now) ? input.now : 0;
  if (!input.live) {
    return {
      tracker: { ...R1_MEET_VOICE_START },
      frame: { mode: 'off', speaking: false, candidateActive: false, voice: 0, ripple: 0 },
    };
  }
  const agent = level(input.agentLevel);
  const candidate = level(input.candidateLevel);

  // A clock that went backwards (it should not) restarts the holds rather than extending them.
  const since = (at: number | null): number => (at === null || now < at ? Infinity : now - at);

  const audible = agent >= R1_MEET_AUDIBLE_LEVEL;
  const lastAudibleAt = audible ? now : previous.lastAudibleAt;
  const speaking = audible || since(lastAudibleAt) <= R1_MEET_SPEAKING_HOLD_MS;

  const loud = candidate >= R1_MEET_CANDIDATE_LEVEL;
  const candidateLastAt = loud ? now : previous.candidateLastAt;
  const withinHold = since(candidateLastAt) <= R1_MEET_CANDIDATE_HOLD_MS;
  const candidateSince = withinHold ? (previous.candidateSince ?? (loud ? now : null)) : null;
  // The loud stretch itself must span the attack: a click followed by quiet never does.
  const candidateActive =
    withinHold
    && candidateSince !== null
    && candidateLastAt !== null
    && candidateLastAt - candidateSince >= R1_MEET_CANDIDATE_ATTACK_MS;

  let mode: R1MeetVoiceMode;
  if (speaking) mode = 'speaking';
  else if (input.agentState === 'thinking') mode = 'thinking';
  else if (input.agentState === 'listening') mode = 'listening';
  else mode = 'idle';

  const ripple =
    mode === 'listening' || mode === 'idle'
      ? Math.max(0, (candidate - R1_MEET_RIPPLE_FLOOR) / (1 - R1_MEET_RIPPLE_FLOOR))
      : 0;

  return {
    tracker: {
      lastAudibleAt: speaking ? lastAudibleAt : null,
      candidateSince,
      candidateLastAt: withinHold ? candidateLastAt : null,
    },
    frame: {
      mode,
      speaking,
      candidateActive,
      voice: speaking ? agent : 0,
      ripple,
    },
  };
}
