/**
 * The Meet glow tile's caption: the interviewer's CURRENT turn only, under the orb, in step with
 * what the meeting hears (owner, 2026-12-03: "make sure the transcript flows well as per the
 * transcript that the candidate is seeing").
 *
 * Input is the interviewer's own transcription, already filtered to the AGENT-kind participant by
 * the room (r1-meet-room.ts, the same rule as the browser flow). livekit-agents 1.6.4 publishes it
 * synchronised to playback; one segment id covers one `say()` (a scripted line, one or several
 * sentences) or one generated reply, its text growing word by word as the audio plays, then
 * `final` (voice/generation.py flushes the text output once per speech). Several lines in a row are
 * several ids. Rules:
 *
 *   - A new segment id is a new turn: it starts clean, and the turn before it is retired.
 *   - A retired id never comes back: late or out-of-order updates of an old turn are dropped
 *     (the last `R1_MEET_CAPTION_RETIRED_MAX` ids are remembered).
 *   - Text never runs ahead of the sound: a turn shows only once she has been audible since it
 *     began, and only while the word is Speaking (which bridges her sentence pauses while the
 *     attribute says `speaking`).
 *   - A turn whose words arrived before her voice is PENDING: an attribute still at `listening`
 *     or `thinking` (it travels separately and can lag) does not end it. It ends if the attribute
 *     leaves `speaking` after having said `speaking` for it (cut off before a sound), if a new id
 *     replaces it, or if she is not heard within `R1_MEET_CAPTION_PENDING_MS`.
 *   - With `lk.agent.state` known, a HEARD turn is over (retired) only when the attribute has left
 *     `speaking` and she is not audible, at once if the meeting side is already talking (a
 *     barge-in). A hidden turn is over as soon as the attribute leaves `speaking`. Candidate audio
 *     alone never ends a turn: a backchannel or her own voice echoed back is not her turn ending.
 *   - With no attribute, the sound alone: the line lingers `R1_MEET_CAPTION_LINGER_MS` after her
 *     sound stops (a finished turn is then retired), and the meeting side talking while she is
 *     silent HIDES it without retiring it.
 *   - A hidden turn comes back only once its text has grown, so an old line can never flash at the
 *     start of her next turn.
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
/** A turn whose words arrived but whose voice has not been heard is dropped after this long. */
export const R1_MEET_CAPTION_PENDING_MS = 3000;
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
  /** She has been audible since this turn's first segment arrived (text never runs ahead of her). */
  heard: boolean;
  /** The text's length when the turn was hidden unfinished; it shows again only once longer. */
  hiddenLength: number | null;
  /** The first frame this turn was current (`performance.now()` ms), for the pending bound. */
  startedAt: number | null;
  /** While not yet heard, the attribute has said `speaking` for this turn. */
  sawSpeaking: boolean;
  /** Ids of finished turns, oldest first, bounded. */
  retired: readonly string[];
}

export const R1_MEET_CAPTION_START: Readonly<R1MeetCaptionState> = Object.freeze({
  turnId: null,
  text: '',
  final: false,
  visible: false,
  lastSpokeAt: null,
  heard: false,
  hiddenLength: null,
  startedAt: null,
  sawSpeaking: false,
  retired: Object.freeze([]) as readonly string[],
});

export interface R1MeetCaptionTick {
  now: number;
  live: boolean;
  /** The word is Speaking (r1-meet-voice.ts `speaking`, which bridges her sentence pauses). */
  speaking: boolean;
  /** Her sound is really there (r1-meet-voice.ts `audible`). */
  audible: boolean;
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
      heard: false,
      hiddenLength: null,
      startedAt: null,
      sawSpeaking: false,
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
  const over = (): R1MeetCaptionState =>
    state.turnId === null && !state.visible
      ? state
      : { ...R1_MEET_CAPTION_START, retired: retire(state, state.turnId) };
  const hide = (): R1MeetCaptionState =>
    state.visible ? { ...state, visible: false, hiddenLength: state.text.length } : state;
  if (!tick.live) return over();
  if (state.turnId === null) return state.visible ? { ...state, visible: false } : state;

  const heard = state.heard || tick.audible;
  const startedAt = state.startedAt ?? tick.now;

  if (!heard) {
    // PENDING: the turn's words arrived but her voice has not. The attribute and the transcription
    // travel separately, so a `listening` or `thinking` that is still on screen when her first
    // words arrive is a lag, not an ending: the turn waits for her audio. It is over when the
    // attribute leaves `speaking` AFTER having said `speaking` for it (cut off before a sound),
    // or when she has not been heard within `R1_MEET_CAPTION_PENDING_MS`.
    const sawSpeaking = state.sawSpeaking || tick.agentState === 'speaking';
    const left = tick.agentState === 'listening' || tick.agentState === 'thinking';
    const waited = tick.now - startedAt;
    if ((state.sawSpeaking && left) || waited > R1_MEET_CAPTION_PENDING_MS || waited < 0) return over();
    if (state.visible || state.startedAt !== startedAt || state.sawSpeaking !== sawSpeaking) {
      return { ...state, visible: false, startedAt, sawSpeaking };
    }
    return state;
  }
  // A hidden turn comes back only once it has grown: a line left over from before a pause, or
  // from a turn whose end was never seen, can never flash at the start of the next one.
  const grown = state.hiddenLength === null || state.text.length > state.hiddenLength;

  if (tick.agentState !== null) {
    // The attribute is known: her turn is over only when it has left `speaking` and she is not
    // audible (at once if the meeting side is already talking: a barge-in). A hidden turn is over
    // as soon as the attribute leaves `speaking`. Candidate audio alone never ends a turn.
    const left = tick.agentState === 'listening' || tick.agentState === 'thinking';
    // (A turn heard only this frame is not "hidden": its voice just began under a lagging attribute.)
    if (left && (!tick.audible || tick.candidateActive || (!state.visible && state.heard))) return over();
    if (tick.speaking && (state.visible || grown)) {
      return { ...state, heard, startedAt, visible: true, lastSpokeAt: tick.now, hiddenLength: null };
    }
    if (!tick.speaking) return { ...hide(), heard, startedAt };
    return heard === state.heard ? state : { ...state, heard, startedAt };
  }

  // No attribute: the sound alone. The meeting side talking while she is silent hides the line
  // (never retires it: a backchannel or her own echo is not the end of her turn).
  if (tick.candidateActive && !tick.audible) return { ...hide(), heard, startedAt };
  if (tick.speaking && (state.visible || grown)) {
    return { ...state, heard, startedAt, visible: true, lastSpokeAt: tick.now, hiddenLength: null };
  }
  if (!state.visible) return heard === state.heard ? state : { ...state, heard, startedAt };
  const quietFor = state.lastSpokeAt === null ? Infinity : tick.now - state.lastSpokeAt;
  if (quietFor < R1_MEET_CAPTION_LINGER_MS && quietFor >= 0) return state;
  // She stopped: the line goes. A finished turn is retired; an unfinished one (a long pause
  // inside one turn) comes back once it grows.
  if (state.final) return over();
  return { ...hide(), heard, startedAt };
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
