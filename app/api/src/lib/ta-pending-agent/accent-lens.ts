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

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.TA_PENDING_AGENT_ACCENT_LENS];
void _contractVisibleEnvReads;

/**
 * TA_PENDING_AGENT_ACCENT_LENS  `on` (trimmed, any case) lets the lens run when a request asks for it. Off (the
 * default): the transcript-only reading has not matched the TAs' own ratings well enough (first check on 30 rated
 * clips: about 6 in 10 agreed, no better than calling everyone cleared), so a request that mentions accent is
 * told so (ACCENT_OFF_NOTE) and is sorted on the rest of what it asks.
 */
export function isAccentLensEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw = source.TA_PENDING_AGENT_ACCENT_LENS;
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

export const ACCENT_LENS_PROMPT = [
  'LANGUAGE LENS (the user asked about accent / MTI / pronunciation).',
  'You cannot hear the call. Work only from countable evidence in the Candidate lines of the transcript; never from',
  'what they say about themselves, and never from a name, place, language, college or company.',
  'Ignore speech-to-text slips on names, brands and numbers.',
  'Look for: (a) garbled words or phrases that make no sense where they stand and look like the recogniser',
  'mis-hearing an unclearly pronounced word, and the Interviewer asking for a repeat or answering something the',
  'candidate did not say; (b) grammar errors (tense, articles, prepositions, agreement, word order); (c) fillers,',
  'immediate repetitions and abandoned sentence starts.',
  'Clarity (a) is the first gate: garbled words in most answers means low whatever the grammar.',
  'With clear lines, (b) and (c) decide: clean, complete, grammatical sentences with few fillers point to high;',
  'errors in most sentences point to low; otherwise medium.',
  'Use the whole range. Start the reason with "Read from the transcript, not heard:".',
].join(' ');

/** Added to the per-candidate rules when a request mentions accent while the lens is off. */
export const ACCENT_OFF_PROMPT = [
  'The request mentions accent, MTI or pronunciation. You cannot hear the call: do NOT judge accent, pronunciation or',
  'mother-tongue influence, and do not guess them from the text. Ignore that part of the request and judge the rest',
  'of it. If nothing else is asked, judge how well the call shows the candidate fits the role in general.',
].join(' ');

export const ACCENT_NOTE =
  'Read from the transcript only: the assistant cannot hear the voice. Treat this as a first sort for language quality, and listen before deciding.';

export const ACCENT_OFF_NOTE =
  'Accent and MTI were not judged: the assistant cannot hear the voice, and reading the transcript did not match the TAs\' own ratings closely enough to trust. This sort uses the rest of your request, the transcript and the AI recommendation.';

const ACCENT_WORDS = /\b(?:non[\s-]?mti|mti'?s?|accents?|accented|pronunciations?|pronounc\w*|mother[\s-]?tongue|neutral[\s-]+english)\b/i;

/** True when the request itself asks about accent / MTI / pronunciation. Deterministic; the model has no say. */
export function requestAsksAccent(text: string): boolean {
  return typeof text === 'string' && ACCENT_WORDS.test(text);
}
