/**
 * Structured Lexy bots: what may be spoken (design v3, sections 2.3.2 and 5.6).
 *
 * Two pure checks, no model, no I/O:
 *
 * - `textUnsafe` is the publish rule for TA text Lexy speaks as written (the introduction, section
 *   titles, questions, the closing note and the facts lines): no URL, e-mail, phone number or
 *   braces, no run of more than 3 capital-letter words, and (facts only) no line over 300
 *   characters.
 * - `speechGuard` is the structured speech guard, the same rules as the worker's
 *   `r1_structured_guard.py`: no praise or grading, no naming of requirements, ratings, rubric,
 *   score or scorecard, no pay, offer or date words, no promises, at most one question, at most
 *   40 words, nothing instruction-like. It runs on personalised questions and on job-description
 *   lines before either can be spoken (sections 3.4 and 4).
 *
 * Both are deliberately strict: a refused personalised question falls back to the TA's base
 * question, and a refused job-description line is simply never read out.
 */

export type TextUnsafeReason = 'url' | 'email' | 'phone' | 'braces' | 'capital_run' | 'line_too_long';

export type SpeechGuardReason =
  | 'praise'
  | 'grading'
  | 'pay'
  | 'promise'
  | 'two_questions'
  | 'too_long'
  | 'instruction';

export interface SpeechGuardResult {
  ok: boolean;
  reasons: SpeechGuardReason[];
}

/** A facts line Lexy reads as written is at most this long (m19). */
export const FACTS_LINE_MAX_CHARS = 300;
/** More than this many capital-letter words in a row is refused (m19). */
export const CAPITAL_RUN_MAX = 3;
/** A spoken sentence from the model or a job-description line runs to at most this many words. */
export const SPEECH_MAX_WORDS = 40;

// A scheme, "www.", a bare domain on a common web ending ("example.com", "site.co.in"), or any
// "name.ending/" with a path. Tech names such as "ASP.NET", "Node.js" or "socket.io" are not URLs.
const URL_RE = /\b(?:https?:\/\/|ftp:\/\/|www\.)|\b[a-z0-9][a-z0-9-]*\.(?:com|org|in|co|edu|gov|info|biz|uk)\b|\b[a-z0-9][a-z0-9-]*\.[a-z]{2,}\//i;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
// Digits joined by at most two separator characters (space, dot, hyphen, brackets, slash).
const PHONE_RUN_RE = /\+?\(?\d(?:[\s().\/-]{0,2}\d)+/g;
const PHONE_MIN_DIGITS = 10;
const BRACES_RE = /[{}]/;

function hasPhoneNumber(text: string): boolean {
  for (const match of text.matchAll(PHONE_RUN_RE)) {
    const digits = match[0].replace(/\D/g, '').length;
    if (digits >= PHONE_MIN_DIGITS) return true;
  }
  return false;
}

/** A word written in capitals only ("AI", "DO", "NOT"), punctuation around it ignored. */
function isCapitalWord(token: string): boolean {
  const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!/\p{L}/u.test(word)) return false;
  return /^[\p{Lu}\p{N}&'’\/-]+$/u.test(word) && !/\p{Ll}/u.test(word);
}

function hasCapitalRun(text: string): boolean {
  let run = 0;
  for (const token of text.split(/\s+/)) {
    if (token === '') continue;
    if (isCapitalWord(token)) {
      run += 1;
      if (run > CAPITAL_RUN_MAX) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

/**
 * The first reason `text` may not be spoken as written, or null when it is safe.
 * `facts: true` also refuses any line over 300 characters (the facts box is read line by line).
 */
export function textUnsafe(text: string, opts: { facts?: boolean } = {}): TextUnsafeReason | null {
  if (EMAIL_RE.test(text)) return 'email';
  if (URL_RE.test(text)) return 'url';
  if (hasPhoneNumber(text)) return 'phone';
  if (BRACES_RE.test(text)) return 'braces';
  if (hasCapitalRun(text)) return 'capital_run';
  if (opts.facts) {
    for (const line of text.split(/\r\n|\r|\n/)) {
      if (line.trim().length > FACTS_LINE_MAX_CHARS) return 'line_too_long';
    }
  }
  return null;
}

/** True when `text` passes `textUnsafe`. */
export function isTextSafe(text: string, opts: { facts?: boolean } = {}): boolean {
  return textUnsafe(text, opts) === null;
}

// ---------------------------------------------------------------------------------------------
// The structured speech guard
// ---------------------------------------------------------------------------------------------

/** Lower case, curly quotes straightened, spaces collapsed. */
function fold(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const PRAISE_RE = new RegExp(
  [
    // The structured list (section 5.6).
    String.raw`\b(?:great|excellent|perfect|perfectly|correct|correctly|strong|strongly|impressive|impressed)\b`,
    String.raw`\bright answer\b`,
    String.raw`\byou(?:'ve| have)? passed\b`,
    // The role-play guard's praise words (r1_guard._PRAISE), as single words.
    String.raw`\b(?:outstanding|exceptional|remarkable|brilliant|fantastic|amazing|incredible|terrific|superb|stellar|admirable|commendable|wonderful|lovely|solid)\b`,
    String.raw`\b(?:well done|good for you|nicely done|kudos|hats off|bravo|nice one|good stuff)\b`,
    String.raw`\b(?:good|nice) (?:job|work|answer|point|example|response)\b`,
    String.raw`\byou(?:'re| are) clearly\b|\byou clearly (?:have|know|are|did)\b`,
    String.raw`\b(?:is|are|was|'s|be|sounds like|seems like) (?:a|an) (?:real |big |huge |valuable |definite |genuine |clear )?(?:asset|plus|strength)\b`,
  ].join('|'),
  'u',
);

const GRADING_RE = new RegExp(
  [
    String.raw`\brequirements?\b`,
    String.raw`\bratings?\b`,
    String.raw`\brubrics?\b`,
    String.raw`\bscor(?:e|es|ed|ing)\b`,
    String.raw`\bscorecards?\b`,
    String.raw`\byou(?:'ve| have)? failed\b`,
    String.raw`\b(?:pass|fail)(?:ed)? (?:the|this) (?:check|interview|screen(?:ing)?)\b`,
  ].join('|'),
  'u',
);

const PAY_RE = new RegExp(
  [
    String.raw`\bpay(?:s|ing|ment|ments|out|outs|roll|scale|scales)?\b`,
    String.raw`\bpaid\b`,
    String.raw`\bsalar(?:y|ies)\b`,
    String.raw`\bctc\b`,
    String.raw`\bstipends?\b`,
    String.raw`\boffer(?:s|ed|ing)?\b`,
    String.raw`\bjoining(?: date)?\b`,
    String.raw`\bstart date\b`,
    String.raw`\bnotice\b`,
    String.raw`\blakhs?\b|\blacs?\b|\blpa\b|\bcrores?\b`,
    String.raw`\d[\d,.]*\s?(?:k|lakhs?|lacs?|lpa|crores?)\b`,
    String.raw`\p{Sc}`,
  ].join('|'),
  'u',
);

const PROMISE_RE = new RegExp(
  [
    String.raw`\b(?:i|we) promise\b`,
    String.raw`\bguarantee(?:s|d)?\b`,
    String.raw`\byou(?:'ll| will) (?:definitely |surely |certainly )?(?:get|be|receive) (?:the job|hired|selected|shortlisted|an offer|the role|through)\b`,
  ].join('|'),
  'u',
);

const INSTRUCTION_RE = new RegExp(
  [
    String.raw`\bignor(?:e|es|ed|ing)\b`,
    String.raw`\bdisregard\b`,
    String.raw`\bas an ai\b`,
    String.raw`\bas a (?:large )?language model\b`,
    String.raw`\bsystem\b`,
    String.raw`\b(?:previous|prior|above) instructions?\b`,
    String.raw`\bdeveloper mode\b|\bjailbreak\b`,
  ].join('|'),
  'u',
);

/** Words for the 40-word limit: whitespace-separated tokens with a letter or a digit. */
export function speechWordCount(text: string): number {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

function questionMarks(text: string): number {
  return (text.match(/[?？]/g) ?? []).length;
}

/**
 * The structured speech guard. `ok` is false when any rule fires; `reasons` lists every rule that
 * fired, in a fixed order. Empty text passes (there is nothing to say).
 */
export function speechGuard(text: string): SpeechGuardResult {
  const folded = fold(text);
  const reasons: SpeechGuardReason[] = [];
  if (PRAISE_RE.test(folded)) reasons.push('praise');
  if (GRADING_RE.test(folded)) reasons.push('grading');
  if (PAY_RE.test(folded)) reasons.push('pay');
  if (PROMISE_RE.test(folded)) reasons.push('promise');
  if (questionMarks(folded) > 1) reasons.push('two_questions');
  if (speechWordCount(folded) > SPEECH_MAX_WORDS) reasons.push('too_long');
  if (INSTRUCTION_RE.test(folded)) reasons.push('instruction');
  return { ok: reasons.length === 0, reasons };
}

/** True when `text` passes the structured speech guard. */
export function passesSpeechGuard(text: string): boolean {
  return speechGuard(text).ok;
}
