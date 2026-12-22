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
 *   structured speech guard.
 * - Facts lines use the facts phone rule of `textUnsafe` (amendment A2), so a pay range such as
 *   "10000-15000" is kept.
 * - At most 60 lines in all, facts first; ids 1, 2, 3 ... in that order.
 */
import { passesSpeechGuard, textUnsafe } from './speech-guard.js';

export const ANSWER_LINE_MAX_CHARS = 300;
export const ANSWER_LINES_MAX = 60;

export type AnswerLineSource = 'facts' | 'jd';

export interface AnswerLine {
  id: number;
  source: AnswerLineSource;
  text: string;
}

export type JdDropReason = 'figure_or_pay' | 'text_unsafe' | 'speech_guard';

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
export const JD_MONTHS = [
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
] as const;
export const JD_WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
export const MAY_MONTH_AFTER = ['in', 'by', 'from', 'until', 'till', 'before', 'after', 'since', 'during', 'of'] as const;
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

/** The job description as trimmed sentences of at most 300 characters (before any filter). */
export function jobDescriptionSentences(jobDescription: string): string[] {
  const out: string[] = [];
  for (const line of jobDescription.split(/\r\n|\r|\n/)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim();
      if (trimmed === '') continue;
      out.push(...splitLongLine(trimmed));
    }
  }
  return out;
}

/** Why a job-description line may not be read out, or null when it may. */
export function jdLineDropReason(line: string): JdDropReason | null {
  if (JD_DROP_RE.test(line)) return 'figure_or_pay';
  if (textUnsafe(line) !== null) return 'text_unsafe';
  if (!passesSpeechGuard(line)) return 'speech_guard';
  return null;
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
  for (const text of jobDescriptionSentences(input.job_description)) {
    const reason = jdLineDropReason(text);
    if (reason === null) candidates.push({ source: 'jd', text });
    else dropped.push({ text, reason });
  }
  const kept = candidates.slice(0, ANSWER_LINES_MAX);
  return {
    lines: kept.map((line, index) => ({ id: index + 1, source: line.source, text: line.text })),
    dropped_jd: dropped,
    over_cap: candidates.length - kept.length,
  };
}
