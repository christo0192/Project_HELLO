/**
 * Structured Lexy bots: the lines Lexy may read out to answer a candidate's questions in the
 * closing (design v3, sections 3.4 and 5.6; owner decisions-3 A3).
 *
 * - Facts lines: the "Facts Lexy may share" box split on line breaks, trimmed, empty lines left
 *   out, each at most 300 characters (a longer line, refused at publish anyway, is left out) and
 *   passing `textUnsafe`. Facts lines keep their figures: pay and dates are said only from here.
 * - Job-description lines: the job description split into sentences (after `.`, `!` or `?`
 *   followed by a space or the end, and at every line break), trimmed; a sentence over 300
 *   characters is split at the last comma or space before 300 (a hard cut at 300 when there is
 *   none). A line is dropped when it contains a digit, a currency sign, a pay or date word, or a
 *   full month or weekday name (`JD_DROP_RE`, amendment A3), fails `textUnsafe`, or fails the
 *   structured speech guard in `statement` mode (ruling G2). Sentences are split with the
 *   guard's own rule (G8.3). When a sentence is dropped for pay or a promise, every other
 *   sentence of its source line is dropped too (G8.2, reason `same_line`).
 * - Facts lines use the facts phone rule of `textUnsafe` (amendment A2), so a pay range such as
 *   "10000-15000" is kept.
 * - At most 60 lines in all, facts first; ids 1, 2, 3 ... in that order.
 */
import { MAY_MONTH_AFTER, MONTH_NAMES, WEEKDAY_NAMES, guardSentences, speechGuard, textUnsafe } from './speech-guard.js';

export const ANSWER_LINE_MAX_CHARS = 300;
export const ANSWER_LINES_MAX = 60;

export type AnswerLineSource = 'facts' | 'jd';

export interface AnswerLine {
  id: number;
  source: AnswerLineSource;
  text: string;
}

/** `same_line` (G8.2): another sentence of the same source line was dropped for pay or a promise. */
export type JdDropReason = 'figure_or_pay' | 'text_unsafe' | 'speech_guard' | 'same_line';

export interface DroppedJdLine {
  text: string;
  reason: JdDropReason;
}

export interface AnswerLinesResult {
  lines: AnswerLine[];
  /** Job-description sentences that will never be read out (the `jd_lines_dropped` warning). */
  dropped_jd: DroppedJdLine[];
  /** Lines left out only because the 60-line cap was reached. */
  over_cap: number;
}

// Amendment A3: date words are FULL month and weekday names only (no abbreviations). "may" is a
// month only directly after one of `MAY_MONTH_AFTER` ("in May", "by may"); "You may work" is not.
// One list each, shared with the speech guard.
export const JD_MONTHS = MONTH_NAMES;
export const JD_WEEKDAYS = WEEKDAY_NAMES;
export { MAY_MONTH_AFTER };
const PAY_AND_DATE_WORDS = [
  String.raw`salar(?:y|ies)`, String.raw`pay(?:s|ing|ment|ments|out|outs|roll|scale|scales)?`, 'paid', 'ctc', 'lpa',
  String.raw`lakhs?`, String.raw`lacs?`, String.raw`crores?`, String.raw`stipends?`, String.raw`bonus(?:es)?`,
  String.raw`compensation`, String.raw`remuneration`, String.raw`wages?`, String.raw`incentives?`, String.raw`esops?`,
  String.raw`packages?`, 'per annum', String.raw`joining`, String.raw`joiners?`, 'join by', String.raw`start dates?`,
  'notice', String.raw`deadlines?`,
];

/**
 * A digit, a currency sign, a pay or date word, a full month or weekday name, or "may" directly
 * after one of `MAY_MONTH_AFTER` (whole words, any case).
 */
export const JD_DROP_RE = new RegExp(
  String.raw`\p{Nd}|\p{Sc}|\b(?:` + [...PAY_AND_DATE_WORDS, ...JD_MONTHS, ...JD_WEEKDAYS].join('|') + String.raw`)\b`
    + String.raw`|\b(?:` + MAY_MONTH_AFTER.join('|') + String.raw`)\s+may\b`,
  'iu',
);

/** Split `text` into pieces of at most 300 characters at the last comma or space before 300. */
export function splitLongLine(text: string, max: number = ANSWER_LINE_MAX_CHARS): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(window.lastIndexOf(','), window.lastIndexOf(' '));
    let head: string;
    let tail: string;
    if (cut <= 0) {
      head = rest.slice(0, max);
      tail = rest.slice(max);
    } else if (window[cut] === ',') {
      head = rest.slice(0, cut + 1);
      tail = rest.slice(cut + 1);
    } else {
      head = rest.slice(0, cut);
      tail = rest.slice(cut + 1);
    }
    head = head.trim();
    if (head !== '') pieces.push(head);
    rest = tail.trim();
  }
  if (rest !== '') pieces.push(rest);
  return pieces;
}

/**
 * The job description by source line, each as trimmed sentences of at most 300 characters (before
 * any filter). Sentences are split with the guard's rule (`guardSentences`, G8.3).
 */
export function jobDescriptionLineSentences(jobDescription: string): string[][] {
  const out: string[][] = [];
  for (const line of jobDescription.split(/\r\n|\r|\n/)) {
    const sentences: string[] = [];
    for (const sentence of guardSentences(line)) {
      const trimmed = sentence.trim();
      if (trimmed !== '') sentences.push(...splitLongLine(trimmed));
    }
    if (sentences.length > 0) out.push(sentences);
  }
  return out;
}

/** The job description as trimmed sentences of at most 300 characters (before any filter). */
export function jobDescriptionSentences(jobDescription: string): string[] {
  return jobDescriptionLineSentences(jobDescription).flat();
}

/**
 * Why a job-description line may not be read out, and whether the reason is pay or a promise
 * (G8.2: then the rest of its source line is dropped too).
 */
function jdDropDetail(line: string): { reason: JdDropReason; payOrPromise: boolean } | null {
  if (JD_DROP_RE.test(line)) return { reason: 'figure_or_pay', payOrPromise: true };
  if (textUnsafe(line) !== null) return { reason: 'text_unsafe', payOrPromise: false };
  const guard = speechGuard(line, { mode: 'statement' });
  if (!guard.ok) {
    return { reason: 'speech_guard', payOrPromise: guard.reasons.includes('pay') || guard.reasons.includes('promise') };
  }
  return null;
}

/** Why a job-description line may not be read out, or null when it may. */
export function jdLineDropReason(line: string): JdDropReason | null {
  return jdDropDetail(line)?.reason ?? null;
}

/** The facts box as trimmed, non-empty lines Lexy may read as written. */
export function factsLines(candidateFacts: string): string[] {
  return candidateFacts
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line.length <= ANSWER_LINE_MAX_CHARS && textUnsafe(line, { facts: true }) === null);
}

/** Build `structured.wrapup.answer_lines` from the pinned version's spoken settings. */
export function buildAnswerLines(input: { candidate_facts: string; job_description: string }): AnswerLinesResult {
  const candidates: Array<{ source: AnswerLineSource; text: string }> = factsLines(input.candidate_facts)
    .map((text) => ({ source: 'facts' as const, text }));
  const dropped: DroppedJdLine[] = [];
  for (const sentences of jobDescriptionLineSentences(input.job_description)) {
    // G8.2 (the reading most protective of candidates): when any sentence of a source line is
    // dropped for pay or a promise, every other sentence of that line goes too, before or after it
    // (the label may have been the dropped part: "The package. Negotiable for the right fit.").
    const details = sentences.map((text) => ({ text, detail: jdDropDetail(text) }));
    const lineTainted = details.some(({ detail }) => detail?.payOrPromise === true);
    for (const { text, detail } of details) {
      if (detail !== null) dropped.push({ text, reason: detail.reason });
      else if (lineTainted) dropped.push({ text, reason: 'same_line' });
      else candidates.push({ source: 'jd', text });
    }
  }
  const kept = candidates.slice(0, ANSWER_LINES_MAX);
  return {
    lines: kept.map((line, index) => ({ id: index + 1, source: line.source, text: line.text })),
    dropped_jd: dropped,
    over_cap: candidates.length - kept.length,
  };
}
