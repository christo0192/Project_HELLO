/**
 * lib/ta-pending-agent/accent-lens.ts — the language-quality ("MTI / accent") lens of the TA-pending assistant.
 *
 * The model cannot hear: the lens reads the transcript only. It runs ONLY when the user's own request text
 * mentions it (requestAsksAccent, a fixed check in code); nothing the model answers can switch it on.
 *
 * ACCENT_LENS_PROMPT is the one place its wording lives: it is replaced after calibration against the TA's
 * ratings without touching anything else. It is appended to the per-candidate system prompt, so keep it short
 * (the whole system prompt must stay under the provider runner's 4,000-character cap).
 */

export const ACCENT_LENS_PROMPT = [
  'LANGUAGE LENS (the user asked about accent / MTI / pronunciation).',
  'You cannot hear the call. Judge only what the transcript can show about how the candidate speaks English:',
  'sentence formation, grammar, filler words, and broken, garbled or repeated phrases in the candidate turns.',
  'Speech-to-text errors on names and numbers are not the candidate\'s fault: do not count them.',
  'Clear, complete, grammatical sentences point to high; frequent broken or garbled phrases point to low.',
  'In the reason, say that this is read from the transcript, not heard.',
].join(' ');

export const ACCENT_NOTE =
  'Read from the transcript only: the assistant cannot hear the voice. Treat this as a first sort for language quality, and listen before deciding.';

const ACCENT_WORDS = /\b(?:non[\s-]?mti|mti'?s?|accents?|accented|pronunciations?|pronounc\w*|mother[\s-]?tongue|neutral[\s-]+english)\b/i;

/** True when the request itself asks about accent / MTI / pronunciation. Deterministic; the model has no say. */
export function requestAsksAccent(text: string): boolean {
  return typeof text === 'string' && ACCENT_WORDS.test(text);
}
