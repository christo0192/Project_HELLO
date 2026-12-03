/**
 * What the Meet glow tile may claim the interviewer is doing, decided from real signals only
 * (owner, 2026-12-03: "the speaking animation only pops up when the bot is speaking, and the
 * listening and thinking, everything pops up only when the bot is actually doing that").
 *
 * One pure step function, called once a frame with what was measured in that frame. It keeps two
 * things apart: the ENERGY (how loud she is now, which moves the orb) and the WORD (which state the
 * tile names).
 *
 *   - AUDIBLE is the sound itself: her audio, measured on the track the page plays into the
 *     meeting, at or above `R1_MEET_AUDIBLE_LEVEL`, held `R1_MEET_SPEAKING_HOLD_MS` across the gaps
 *     between syllables. It starts on the first audible frame (at 15 fps at most one frame, ~67 ms,
 *     plus the meter's ~21 ms window) and ends within about 0.45 s of the sound stopping. `voice`
 *     (the energy) is her real level while audible and 0 otherwise: the orb never bristles over
 *     silence.
 *   - SPEAKING (the word) is audible, whatever `lk.agent.state` says. It also BRIDGES the pause
 *     between her sentences: while the attribute still says `speaking` and she was audible within
 *     `R1_MEET_SPEAKING_BRIDGE_MS`, the word stays (the orb is calm in the gap, `voice` is 0). A
 *     stale attribute beyond the bridge ends it. With no attribute there is no bridge.
 *   - THINKING only while the attribute says `thinking` and she is not speaking. No attribute, no
 *     thinking: it is never inferred from timing.
 *   - LISTENING (the word) follows the attribute `listening`. The ripple is not decided here: it
 *     moves with the meeting audio's own level (`ripple`), so a silent meeting gives a calm orb.
 *   - Anything else (`initializing`, `speaking` over a long silence, no attribute) is IDLE: no word.
 *   - DWELL: the word moves to thinking or listening (or back to idle from them) only once the new
 *     value has held `R1_MEET_WORD_DWELL_MS`, so a false end of turn that sits in `thinking` for a
 *     moment, or an attribute that flips between two of her lines, never blips a word. Speaking is
 *     always immediate, and so is leaving it (to idle, until the next word has held).
 *   - Outside a live interview the mode is OFF: no word and no speech animation at all.
 *
 * `candidateActive` is the meeting audio above `R1_MEET_CANDIDATE_LEVEL` for at least
 * `R1_MEET_CANDIDATE_ATTACK_MS` (a cough or a click is not a turn), held `R1_MEET_CANDIDATE_HOLD_MS`.
 *
 * Levels are 0..1 on the meter's scale (r1-meet-levels.ts: -60 dBFS RMS is 0, -10 dBFS is 1).
 */

import type { R1AgentState } from './r1-agent';

/** Her audio is audible at or above this level (about -48 dBFS RMS; TTS silence is far below). */
export const R1_MEET_AUDIBLE_LEVEL = 0.24;
/** Audible holds this long after the last audible frame, bridging syllables and short pauses. */
export const R1_MEET_SPEAKING_HOLD_MS = 350;
/**
 * The word "Speaking" bridges a silence this long while the attribute still says `speaking`. One
 * legacy transcription segment is one `say()` or one generated reply, often several sentences; the
 * TTS leaves a sentence pause of a few hundred milliseconds and a streamed reply can stall for
 * longer between sentence chunks. 1.5 s covers both, and a stale attribute still ends the word
 * within 1.5 s of her last sound.
 */
export const R1_MEET_SPEAKING_BRIDGE_MS = 1500;
/** Thinking / listening (and idle after them) must hold this long before the word changes. */
export const R1_MEET_WORD_DWELL_MS = 250;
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
  /** The word on screen (never 'off'; 'off' is not tracked). */
  shown: Exclude<R1MeetVoiceMode, 'off'>;
  /** A word waiting out its dwell, and since when. */
  pending: Exclude<R1MeetVoiceMode, 'off' | 'speaking'> | null;
  pendingSince: number | null;
}

export interface R1MeetVoiceFrame {
  /** The word (and look) the tile shows. */
  mode: R1MeetVoiceMode;
  /** True exactly when `mode === 'speaking'` (it includes the bridge between her sentences). */
  speaking: boolean;
  /** Her sound is really there now (held across syllables); never true in a bridged pause. */
  audible: boolean;
  /** Someone on the meeting side is talking (sustained, held). */
  candidateActive: boolean;
  /** How loud she is right now, 0..1; 0 unless audible. Drives the orb's swell. */
  voice: number;
  /** How much the meeting audio moves the ripple, 0..1; 0 unless she is silent and it is live. */
  ripple: number;
}

export const R1_MEET_VOICE_START: Readonly<R1MeetVoiceTracker> = Object.freeze({
  lastAudibleAt: null,
  candidateSince: null,
  candidateLastAt: null,
  shown: 'idle',
  pending: null,
  pendingSince: null,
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
      frame: { mode: 'off', speaking: false, audible: false, candidateActive: false, voice: 0, ripple: 0 },
    };
  }
  const agent = level(input.agentLevel);
  const candidate = level(input.candidateLevel);

  // A clock that went backwards (it should not) restarts the holds rather than extending them.
  const since = (at: number | null): number => (at === null || now < at ? Infinity : now - at);

  const loudNow = agent >= R1_MEET_AUDIBLE_LEVEL;
  const lastAudibleAt = loudNow ? now : previous.lastAudibleAt;
  const audible = loudNow || since(lastAudibleAt) <= R1_MEET_SPEAKING_HOLD_MS;
  const bridged =
    !audible && input.agentState === 'speaking' && since(lastAudibleAt) <= R1_MEET_SPEAKING_BRIDGE_MS;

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

  // What the signals say right now, before the dwell.
  let raw: Exclude<R1MeetVoiceMode, 'off'>;
  if (audible || bridged) raw = 'speaking';
  else if (input.agentState === 'thinking') raw = 'thinking';
  else if (input.agentState === 'listening') raw = 'listening';
  else raw = 'idle';

  // The dwell: speaking at once; leaving speaking at once (to idle); every other change waits.
  let shown = previous.shown;
  let pending = previous.pending;
  let pendingSince = previous.pendingSince;
  if (raw === 'speaking') {
    shown = 'speaking';
    pending = null;
    pendingSince = null;
  } else {
    if (shown === 'speaking') shown = 'idle';
    if (raw === shown) {
      pending = null;
      pendingSince = null;
    } else if (pending === raw && pendingSince !== null && since(pendingSince) >= R1_MEET_WORD_DWELL_MS) {
      shown = raw;
      pending = null;
      pendingSince = null;
    } else if (pending !== raw || pendingSince === null || now < pendingSince) {
      pending = raw;
      pendingSince = now;
    }
  }

  const ripple =
    shown === 'listening' || shown === 'idle'
      ? Math.max(0, (candidate - R1_MEET_RIPPLE_FLOOR) / (1 - R1_MEET_RIPPLE_FLOOR))
      : 0;

  return {
    tracker: {
      lastAudibleAt,
      candidateSince,
      candidateLastAt: withinHold ? candidateLastAt : null,
      shown,
      pending,
      pendingSince,
    },
    frame: {
      mode: shown,
      speaking: shown === 'speaking',
      audible,
      candidateActive,
      voice: audible ? agent : 0,
      ripple,
    },
  };
}
