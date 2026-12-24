/**
 * lib/ta-pending-agent/accent-lens.ts — the language-quality ("MTI / accent") lens of the TA-pending assistant.
 *
 * In `on` mode the model cannot hear: the lens reads the transcript only. In `audio` mode the hint is the stored
 * result of the accent listening agent (a voice model run on the call recording). Either runs ONLY when the user's
 * own request text mentions it (requestAsksAccent, a fixed check in code); nothing the model answers can switch it
 * on, though the interpret step may switch it off for a run ("ignore accent").
 *
 * ACCENT_LENS_PROMPT is the one place its wording lives: it is replaced after calibration against the TA's
 * ratings without touching anything else. It is appended to the per-candidate system prompt, so keep it short
 * (the whole system prompt must stay under the provider runner's 4,000-character cap).
 */

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.TA_PENDING_AGENT_ACCENT_LENS];
void _contractVisibleEnvReads;

/**
 * TA_PENDING_AGENT_ACCENT_LENS  how a request that asks about accent / MTI is handled (trimmed, any case; read at use):
 *   off    (the default, and any other value) the transcript-only reading has not matched the TAs' own ratings well
 *          enough (first check on 30 rated clips: about 6 in 10 agreed, no better than calling everyone cleared), so
 *          the request is told so (ACCENT_OFF_NOTE) and is sorted on the rest of what it asks.
 *   on     the transcript lens (ACCENT_LENS_PROMPT): the model reads language quality from the transcript.
 *   audio  (M060) the stored accent listening results (lib/accent-audio/reader.ts) are the hint for the accent part:
 *          each candidate's judge prompt gets an <accent_listening> block written by our code only.
 */
export type AccentLensMode = 'off' | 'on' | 'audio';

/** The mode from a raw value: exactly `on` or `audio` (trimmed, any case); anything else is `off`. */
export function parseAccentLensMode(raw: unknown): AccentLensMode {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return v === 'on' || v === 'audio' ? v : 'off';
}

export function accentLensMode(source: NodeJS.ProcessEnv = process.env): AccentLensMode {
  return parseAccentLensMode(source.TA_PENDING_AGENT_ACCENT_LENS);
}

/** The configured mode as `GET /api/ta-pending-agent` names it (`on` is the transcript lens). */
export function accentApiMode(mode: AccentLensMode): 'audio' | 'transcript' | 'off' {
  return mode === 'on' ? 'transcript' : mode;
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

/**
 * The run note in audio mode (computed when the run finishes): `missing` of the `looked` candidates whose call was read
 * had no listening result.
 */
export function accentAudioNote(missing: number, looked: number): string {
  if (looked <= 0 || missing >= looked) {
    // Nothing was heard for anyone in this run: the sort did not use listening at all, so the note must not say so.
    return 'No candidate in this run had a listening result yet (no usable recording, under 20 seconds of speech, '
      + 'could not be listened to, or not listened to yet), so accent did not change this sort: it uses the rest of your '
      + 'request, the transcript and the AI recommendation.';
  }
  return 'Accent was sorted by listening to the call recording with a voice model, not from the text. It is a first sort, '
    + 'not a verdict: on a 30-clip test it put the better-rated speaker first in about 3 of 4 pairs, which is below our own '
    + 'bar, and it learned from US Program Advisor calls only, so it is untested on other jobs. '
    + `${missing} of ${looked} candidates had no listening result (no usable recording, under 20 seconds of speech, could not be listened to, or not listened to yet).`;
}

/** The run note in audio mode when the stored listening results could not be read. */
export const ACCENT_AUDIO_READ_FAILED_NOTE =
  'Accent could not be checked this time; this sort uses the rest of your request, the transcript and the AI recommendation.';

const ACCENT_WORDS = /\b(?:non[\s-]?mti|mti'?s?|accents?|accented|pronunciations?|pronounc\w*|mother[\s-]?tongue|neutral[\s-]+english|clarity[\s-]+of[\s-]+speech|speech[\s-]+clarity)\b/i;

/**
 * True when the request itself asks about accent / MTI / pronunciation. Deterministic: the model can never switch it
 * on (the interpret step may only switch it OFF for a run, when the request says to ignore accent).
 */
export function requestAsksAccent(text: string): boolean {
  return typeof text === 'string' && ACCENT_WORDS.test(text);
}

/*
 * THE NEGATION RULE (requestIgnoresAccent), fixed in code, a second way to switch the lens off besides the model's
 * `ignore_accent` (it can only switch OFF, never on). The request switches the lens off for the run when one of these
 * phrases stands within three words of an accent word (ACCENT_WORDS), before or after it, in the same sentence:
 *   ignore, ignoring, don't / do not consider, don't / do not care about, doesn't / does not matter, regardless of,
 *   irrespective of, no need to check, without considering, not based on
 * and `skip` / `skipping` only directly before the accent word (one of "the", "any", "their" may stand between):
 * "skip anyone with strong MTI" asks to sort ON accent and keeps the lens.
 * The rule does not read what comes before the phrase: "don't ignore accent" also switches the lens off (the safe
 * side; the user can ask again without the phrase). "no MTI" and "non MTI first" hold no phrase and stay on.
 * Apostrophes may be straight or curly or left out ("dont"); case is ignored.
 */
const NEGATION = String.raw`(?:ignore|ignoring|(?:don'?t|do\s+not)\s+consider|(?:don'?t|do\s+not)\s+care\s+about|(?:doesn'?t|does\s+not)\s+matter|regardless\s+of|irrespective\s+of|no\s+need\s+to\s+check|without\s+considering|not\s+based\s+on)`;
const SEP = String.raw`[,:]?\s+`;
const GAP = String.raw`(?:${SEP}[^\s.!?;]+){0,3}?`;
const ACCENT_SRC = ACCENT_WORDS.source;
const IGNORES_ACCENT = [
  new RegExp(String.raw`\b${NEGATION}${GAP}${SEP}${ACCENT_SRC}`, 'i'),
  new RegExp(String.raw`${ACCENT_SRC}${GAP}${SEP}${NEGATION}\b`, 'i'),
  new RegExp(String.raw`\bskip(?:ping)?\s+(?:(?:the|any|their)\s+)?${ACCENT_SRC}`, 'i'),
];

/** True when the request says to leave accent out (THE NEGATION RULE above). */
export function requestIgnoresAccent(text: string): boolean {
  if (typeof text !== 'string') return false;
  const t = text.replace(/[\u2018\u2019\u02bc]/g, "'");
  return IGNORES_ACCENT.some((re) => re.test(t));
}

/** Words that tie a sentence of a reason to the accent listening result. */
const LISTENING_WORDS = new RegExp(String.raw`${ACCENT_SRC}|\b(?:sound\w*|speech|spoken|voice|listen\w*|reference\s+group)\b`, 'i');
const FIGURE = /\b(?:thirds?|percentiles?)\b|\d*\.\d+/i;
/** What is left when every sentence of a reason was a figure about accent. */
export const ACCENT_FIGURE_FALLBACK = 'Sorted with the accent listening result and the call.';

/**
 * Rule 6 backstop (audio mode): the judge must never put a third, a percentile or a number from the listening result
 * in a reason. A sentence that holds "third", "percentile" or a decimal (0.49) AND accent / listening wording is taken
 * out; the rest of the reason is kept.
 */
export function stripAccentFigures(reason: string): string {
  if (typeof reason !== 'string' || reason === '') return reason;
  const sentences = reason.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !(FIGURE.test(s) && LISTENING_WORDS.test(s)));
  if (kept.length === sentences.length) return reason;
  const out = kept.join(' ').trim();
  return out === '' ? ACCENT_FIGURE_FALLBACK : out;
}
