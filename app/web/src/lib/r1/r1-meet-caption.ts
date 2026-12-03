/**
 * The Meet glow tile's caption: the interviewer's CURRENT turn only, under the orb, in step with
 * what the meeting hears (owner, 2026-12-03: "make sure the transcript flows well as per the
 * transcript that the candidate is seeing").
 *
 * Input is the interviewer's own transcription, already filtered to the AGENT-kind participant by
 * the room (r1-meet-room.ts, the same rule as the browser flow). livekit-agents publishes it
 * synchronised to playback: one segment id per spoken turn, its text growing word by word as the
 * audio plays, then `final`. Rules:
 *
 *   - A new segment id is a new turn: it starts clean, and the turn before it is retired.
 *   - A retired id never comes back: late or out-of-order updates of an old turn are dropped
 *     (the last `R1_MEET_CAPTION_RETIRED_MAX` ids are remembered).
 *   - Text never runs ahead of the sound: the caption is visible only while she is audibly
 *     speaking (r1-meet-voice.ts) and for `R1_MEET_CAPTION_LINGER_MS` after, so it clears within
 *     about a second of her stopping. Text that arrives before her audio waits for it.
 *   - It clears AT ONCE when the meeting side starts talking while she is not audible, or while
 *     the attribute says she stopped (a barge-in): that turn is retired.
 *   - Words appear as the transcription delivers them; nothing is paced here. A long turn rolls in
 *     caption-sized chunks (`chunkR1MeetCaption`); the tile shows the chunk being spoken.
 *   - Bounded: a segment id longer than 128 characters is ignored, a turn keeps at most
 *     `R1_MEET_CAPTION_MAX_CHARS` characters, a word at most 40.
 *
 * The text is held in memory for the frame that draws it and nowhere else: it is never logged,
 * stored or sent. Pure functions, no clock of their own.
 */

import type { R1AgentState } from './r1-agent';

export const R1_MEET_CAPTION_LINGER_MS = 600;
export const R1_MEET_CAPTION_MAX_CHARS = 4000;
export const R1_MEET_CAPTION_RETIRED_MAX = 64;
const MAX_ID_LENGTH = 128;
const MAX_WORD_LENGTH = 40;
/** A chunk closes past this many characters (two lines at 30px in the 560px caption box)... */
const CHUNK_CHARS = 52;
/** ...or at a sentence end once it holds this many. */
const CHUNK_SENTENCE_CHARS = 22;

export interface R1MeetCaptionSegment {
  id: string;
  text: string;
  final: boolean;
}

export interface R1MeetCaptionState {
  /** The segment id of the current turn, or null between turns. */
  turnId: string | null;
  text: string;
  final: boolean;
  visible: boolean;
  /** When she was last audible during this turn (`performance.now()` ms). */
  lastSpokeAt: number | null;
  /** Ids of finished turns, oldest first, bounded. */
  retired: readonly string[];
}

export const R1_MEET_CAPTION_START: Readonly<R1MeetCaptionState> = Object.freeze({
  turnId: null,
  text: '',
  final: false,
  visible: false,
  lastSpokeAt: null,
  retired: Object.freeze([]) as readonly string[],
});

export interface R1MeetCaptionTick {
  now: number;
  live: boolean;
  /** She is audible (r1-meet-voice.ts `speaking`). */
  speaking: boolean;
  /** The meeting side is talking (r1-meet-voice.ts `candidateActive`). */
  candidateActive: boolean;
  agentState: R1AgentState | null;
}

/** What the tile draws: the words of the current chunk, keyed so a new chunk replaces the line. */
export interface R1MeetCaptionView {
  key: string;
  words: readonly string[];
}

function retire(state: R1MeetCaptionState, id: string | null): readonly string[] {
  if (id === null || state.retired.includes(id)) return state.retired;
  return [...state.retired, id].slice(-R1_MEET_CAPTION_RETIRED_MAX);
}

function cleanText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, R1_MEET_CAPTION_MAX_CHARS);
}

/** Fold the interviewer's transcription segments into the caption state. */
export function applyR1MeetCaptionSegments(
  previous: R1MeetCaptionState,
  segments: readonly R1MeetCaptionSegment[],
): R1MeetCaptionState {
  let state = previous;
  for (const segment of segments) {
    if (!segment || typeof segment.id !== 'string') continue;
    const id = segment.id;
    if (id.length === 0 || id.length > MAX_ID_LENGTH) continue;
    if (state.retired.includes(id)) continue;
    const text = cleanText(segment.text);
    const final = segment.final === true;
    if (id === state.turnId) {
      // The same turn grows. An older, shorter delivery that arrives late never shrinks it; the
      // final text always wins (an interrupted turn is cut back to what was heard).
      const stale = !final && state.text.startsWith(text) && text.length < state.text.length;
      if (stale || state.final) continue;
      state = { ...state, text, final };
      continue;
    }
    if (!text) continue;
    // A new turn: the old one is over, whatever it was doing.
    state = {
      turnId: id,
      text,
      final,
      visible: false,
      lastSpokeAt: null,
      retired: retire(state, state.turnId),
    };
  }
  return state;
}

/** Advance the caption by one frame of what the meeting hears. */
export function tickR1MeetCaption(
  previous: R1MeetCaptionState,
  tick: R1MeetCaptionTick,
): R1MeetCaptionState {
  const state = previous;
  if (!tick.live) {
    if (state.turnId === null && !state.visible) return state;
    return { ...R1_MEET_CAPTION_START, retired: retire(state, state.turnId) };
  }
  const stoppedByAttribute = tick.agentState !== null && tick.agentState !== 'speaking';
  if (tick.candidateActive && (!tick.speaking || stoppedByAttribute)) {
    // A barge-in, or the candidate answering: her turn is over at once.
    if (state.turnId === null && !state.visible) return state;
    return { ...R1_MEET_CAPTION_START, retired: retire(state, state.turnId) };
  }
  if (tick.speaking) {
    if (state.turnId === null) return state.visible ? { ...state, visible: false } : state;
    return { ...state, visible: true, lastSpokeAt: tick.now };
  }
  if (!state.visible) return state;
  const quietFor = state.lastSpokeAt === null ? Infinity : tick.now - state.lastSpokeAt;
  if (quietFor < R1_MEET_CAPTION_LINGER_MS && quietFor >= 0) return state;
  // She stopped: the line goes. A finished turn is retired; an unfinished one (a long pause
  // inside one turn) comes back when she carries on.
  if (state.final) return { ...R1_MEET_CAPTION_START, retired: retire(state, state.turnId) };
  return { ...state, visible: false };
}

export interface R1MeetCaptionChunk {
  /** Index of the chunk's first word in the turn. */
  start: number;
  words: string[];
}

/**
 * Cut a turn's words into caption-sized chunks, from the start, so chunks never move as words
 * arrive (the design samples' `chunksOf`): a chunk closes past 52 characters, or at a sentence end
 * once it holds 22. The last chunk stays open.
 */
export function chunkR1MeetCaption(words: readonly string[]): R1MeetCaptionChunk[] {
  const chunks: R1MeetCaptionChunk[] = [];
  let current: string[] = [];
  let length = 0;
  let start = 0;
  words.forEach((word, index) => {
    current.push(word);
    length += word.length + 1;
    if (length > CHUNK_CHARS || (/[.?!]$/.test(word) && length > CHUNK_SENTENCE_CHARS)) {
      chunks.push({ start, words: current });
      start = index + 1;
      current = [];
      length = 0;
    }
  });
  if (current.length > 0) chunks.push({ start, words: current });
  return chunks;
}

/** What to draw now, or null for no caption. */
export function viewR1MeetCaption(state: R1MeetCaptionState): R1MeetCaptionView | null {
  if (!state.visible || state.turnId === null || !state.text) return null;
  const words = state.text
    .split(' ')
    .filter((word) => word.length > 0)
    .map((word) => (word.length > MAX_WORD_LENGTH ? `${word.slice(0, MAX_WORD_LENGTH - 1)}…` : word));
  const chunks = chunkR1MeetCaption(words);
  if (chunks.length === 0) return null;
  const index = chunks.length - 1;
  return { key: `${state.turnId}:${index}`, words: chunks[index].words };
}
