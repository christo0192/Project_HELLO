/**
 * Ask Hiku (M047 "alive", ruling R70): the working row's state, as pure functions.
 *
 * From the moment a message is sent (before any server answer) until the turn ends, a Hiku row sits
 * under the newest message. What it says:
 *
 *   - `words`: a rotating line of short playful words (HIKU_WORKING_WORDS), none repeated in one wait,
 *     changing every 2 to 3 seconds (8 seconds under reduced motion);
 *   - `label`: the server's own words for the real step (a tool label), shown instead of the words;
 *   - `plain`: plain words only, after Confirm or Not yet, for a halt, pause, go-live or resume, and
 *     after an error (no jokes when it matters);
 *   - `queued`: the server's queue line, still (the animation ends at once);
 *   - `stopping`: after Stop, still, until the turn ends.
 *
 * After about 12 seconds a calm "Still on it" with the seconds is added; after about 30 seconds it says
 * it is taking longer than usual and that Stop is there. Stopped, refused, failed and lost connection end
 * the row (the page stops passing `waiting`).
 */
import { HIKU_COPY, HIKU_WORKING_WORDS } from './copy';
import { clampLabel } from './format';
import type { HikuCachedDetail } from './cache';
import type { HikuStatus } from './types';

export const STILL_AFTER_MS = 12_000;
export const SLOW_AFTER_MS = 30_000;
/** Word changes: every 2 to 3 seconds; under reduced motion, a slow 8 seconds with no animation. */
export const WORD_MIN_MS = 2_000;
export const WORD_SPREAD_MS = 1_000;
export const WORD_REDUCED_MS = 8_000;

/** Why the row uses plain words ('decline': after Not yet, when nothing was meant to run). */
export type PlainReason = 'confirm' | 'decline' | 'serious' | 'after_error';

export type WorkingMode = 'words' | 'label' | 'plain' | 'queued' | 'stopping';

export interface WorkingInput {
  status: HikuStatus | null;
  plain: PlainReason | null;
  stopping: boolean;
  /** A turn exists that Stop can stop. */
  canStop: boolean;
  elapsedMs: number;
}

export interface WorkingView {
  mode: WorkingMode;
  /** The words shown for every mode but `words` (whose words come from `wordAt`). */
  text: string | null;
  /** Moving parts on (the mark, the shimmer). Off for queued and stopping. */
  animate: boolean;
  /** The calm second line, or null. */
  note: string | null;
  /** What a screen reader hears (said when it changes, so it stays the same for the whole wait). */
  spoken: string;
}

/** A halt, pause, go-live or resume, said in the user's own message: plain words only. */
// "resume" the verb only: "resume calling", "resume the job", "resumed", "resuming"; a candidate's
// resume (the noun: "her resume", "resumes") keeps the playful words.
const SERIOUS =
  /\b(?:halt\w*|paus\w*|unpaus\w*|resum(?:ed|ing)|resume\s+(?:all\b|the\b|it\b|calling|calls|dialling|dialing|screening|job)|go(?:es|ing)?[\s-]?live|live|stop\s+(?:all\s+|the\s+)?(?:calling|calls|dialling|dialing)|emergency)\b/i;

export function isSeriousText(text: string | null | undefined): boolean {
  return typeof text === 'string' && SERIOUS.test(text);
}

/**
 * Why this wait takes plain words, from the chat: a Confirm or Not yet press (or the confirmation turn it
 * started; `decision` says which), the newest user message about a halt, pause, go-live or resume, or an
 * error reply just before the newest user message.
 */
export function plainReason(
  detail: HikuCachedDetail | null | undefined,
  opts: { confirmPressed?: boolean; confirmTurnId?: string | null; decision?: 'confirm' | 'decline' } = {},
): PlainReason | null {
  const decided: PlainReason = opts.decision === 'decline' ? 'decline' : 'confirm';
  if (opts.confirmPressed) return decided;
  if (opts.confirmTurnId && detail?.turn?.id === opts.confirmTurnId) return decided;
  const messages = detail?.messages ?? [];
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].author === 'user') {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return null;
  if (isSeriousText(messages[lastUser].body)) return 'serious';
  for (let i = lastUser - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.author === 'user') break;
    if (m.kind === 'error') return 'after_error';
    if (m.author === 'hiku') break;
  }
  return null;
}

function noteFor(elapsedMs: number, canStop: boolean): string | null {
  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  if (elapsedMs >= SLOW_AFTER_MS) return HIKU_COPY.workingSlow(seconds, canStop);
  if (elapsedMs >= STILL_AFTER_MS) return HIKU_COPY.workingStill(seconds);
  return null;
}

/** What the row shows, from what the page knows. */
export function workingView(input: WorkingInput): WorkingView {
  const slowSpoken = input.elapsedMs >= SLOW_AFTER_MS ? HIKU_COPY.workingSlowSpoken(input.canStop) : HIKU_COPY.working;
  if (input.stopping) return { mode: 'stopping', text: HIKU_COPY.workingStopping, animate: false, note: null, spoken: HIKU_COPY.working };
  if (input.status?.kind === 'queued') {
    const text = clampLabel(input.status.text);
    return { mode: 'queued', text, animate: false, note: null, spoken: text };
  }
  const note = noteFor(input.elapsedMs, input.canStop);
  if (input.status?.kind === 'tool') {
    // Calibration slice 1: what Hiku wrote beside the call (server-checked) shows instead of the tool's label.
    return { mode: 'label', text: clampLabel(input.status.note ?? input.status.label), animate: true, note, spoken: slowSpoken };
  }
  if (input.plain) {
    return { mode: 'plain', text: input.plain === 'confirm' ? HIKU_COPY.workingConfirm : HIKU_COPY.workingPlain, animate: true, note, spoken: slowSpoken };
  }
  return { mode: 'words', text: null, animate: true, note, spoken: slowSpoken };
}

/* ── Word rotation ─────────────────────────────────────────────────────── */

/** A small seeded generator (mulberry32): the same seed gives the same order and the same delays. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The words in this wait's order: every word once (a seeded shuffle). */
export function wordOrder(seed: number, words: readonly string[] = HIKU_WORKING_WORDS): string[] {
  const out = [...words];
  const next = random(seed);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** How long word `index` stays: 2 to 3 seconds, or 8 under reduced motion. */
export function wordDelayMs(seed: number, index: number, reduced: boolean): number {
  if (reduced) return WORD_REDUCED_MS;
  const next = random((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  return WORD_MIN_MS + Math.floor(next() * WORD_SPREAD_MS);
}

/**
 * The index of the word shown after `elapsedMs` of this wait. When every word has been shown the last
 * one stays (no word repeats in one wait).
 */
export function wordIndexAt(elapsedMs: number, seed: number, count: number, reduced: boolean): number {
  let t = 0;
  for (let i = 0; i < count - 1; i += 1) {
    t += wordDelayMs(seed, i, reduced);
    if (elapsedMs < t) return i;
  }
  return Math.max(0, count - 1);
}

/** When the next word change is due after `elapsedMs` (null when the last word stays). */
export function nextWordChangeMs(elapsedMs: number, seed: number, count: number, reduced: boolean): number | null {
  let t = 0;
  for (let i = 0; i < count - 1; i += 1) {
    t += wordDelayMs(seed, i, reduced);
    if (elapsedMs < t) return t;
  }
  return null;
}

/** The waiting row is up: a message on its way, a turn queued or running, or a Confirm press in flight. */
export function isWaiting(detail: HikuCachedDetail | null | undefined, opts: { confirmPressed?: boolean; lostTouch?: boolean } = {}): boolean {
  if (opts.lostTouch) return false;
  if (opts.confirmPressed) return true;
  if (!detail) return false;
  if (detail.turn && (detail.turn.state === 'queued' || detail.turn.state === 'running')) return true;
  return detail.messages.some((m) => m.local?.state === 'sending');
}
