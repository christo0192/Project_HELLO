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
 *   score or scorecard, pay and dates only asked about, never stated, offered or promised
 *   (amendment A1), no promises, at most one question, at most 40 words, nothing
 *   instruction-like. It runs on personalised questions and on job-description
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

/** The strict phone rule (every TA text except facts lines): 10+ digits joined as above. */
function hasPhoneNumber(text: string): boolean {
  for (const match of text.matchAll(PHONE_RUN_RE)) {
    const digits = match[0].replace(/\D/g, '').length;
    if (digits >= PHONE_MIN_DIGITS) return true;
  }
  return false;
}

// Amendment A2, facts lines only: a phone number is 10 or more CONSECUTIVE digits (an optional
// leading "+" changes nothing), or a "+" followed by 8 or more digits joined by the separators
// above. Digit groups split by spaces, hyphens, commas or "to" ("10000-15000") are a pay range.
const FACTS_PHONE_CONSECUTIVE_RE = /\d{10,}/;
const FACTS_PHONE_PLUS_RE = /\+\(?\d(?:[\s().\/-]{0,2}\d)*/g;
const FACTS_PHONE_PLUS_MIN_DIGITS = 8;

/** The facts-line phone rule (amendment A2). */
function hasFactsPhoneNumber(text: string): boolean {
  if (FACTS_PHONE_CONSECUTIVE_RE.test(text)) return true;
  for (const match of text.matchAll(FACTS_PHONE_PLUS_RE)) {
    if (match[0].replace(/\D/g, '').length >= FACTS_PHONE_PLUS_MIN_DIGITS) return true;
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
 * `facts: true` uses the facts-line phone rule (amendment A2) and also refuses any line over 300
 * characters (the facts box is read line by line).
 */
export function textUnsafe(text: string, opts: { facts?: boolean } = {}): TextUnsafeReason | null {
  if (EMAIL_RE.test(text)) return 'email';
  if (URL_RE.test(text)) return 'url';
  if (opts.facts ? hasFactsPhoneNumber(text) : hasPhoneNumber(text)) return 'phone';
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

// ---------------------------------------------------------------------------------------------
// Pay and dates (amendment A1): Lexy may ASK the candidate about pay, notice and dates; she never
// STATES, OFFERS or PROMISES them. Checked sentence by sentence on the folded text (lower case,
// curly quotes straightened). Every list is matched as whole words, a space inside a phrase
// matching any run of spaces. The worker guard (`r1_structured_guard.py`) mirrors these lists.
// ---------------------------------------------------------------------------------------------

/** Pay and date words. "notice" is not here: it counts only in `NOTICE_PHRASES`. */
export const PAY_DATE_WORDS = [
  'pay', 'pays', 'paying', 'payment', 'payments', 'payout', 'payouts', 'payroll', 'pay scale', 'paid',
  'salary', 'salaries', 'ctc', 'stipend', 'stipends', 'compensation', 'remuneration', 'wage', 'wages',
  'bonus', 'bonuses', 'incentive', 'incentives', 'package', 'packages',
  'lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'crore', 'crores',
  'joining', 'joining date', 'start date', 'start dates',
] as const;

/** "notice" is a pay/date word only in these phrases. */
export const NOTICE_PHRASES = ['notice period', 'serving notice', 'your notice', 'the notice'] as const;

/**
 * Offer phrases: Lexy making, extending or promising an offer; refused in any sentence, statement
 * or question. The bare word "offer" is not refused ("Do you have another offer?").
 */
export const OFFER_PHRASES = [
  'we offer', 'we can offer', 'i can offer', 'make you an offer', 'extend an offer', 'extend you an offer',
  'offer you', 'offer letter', 'an offer from us',
] as const;

/** First-person offer or commitment phrases: a pay/date question carrying one is refused. */
export const COMMITMENT_PHRASES = [
  'we offer', 'we can offer', 'we will', "we'll", 'i can offer', 'you will get', "you'll get",
  'the role pays', 'the salary is', 'your salary will',
] as const;

/** Currency codes that make a figure (currency signs are any Unicode currency symbol, \p{Sc}). */
export const CURRENCY_CODES = ['rs', 'inr', 'usd', 'eur', 'gbp', 'aed', 'sgd', 'cad', 'aud'] as const;

/**
 * Number words; followed by a `PAY_UNITS` word they make a pay figure ("five lakh"), followed by a
 * `TIME_UNITS` word another figure ("sixty days").
 */
export const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand',
] as const;

/**
 * Pay units (amendment A1b): after a number in digits (spaces, a hyphen or nothing between:
 * "15 lakh", "12LPA", "50k") or a number word (space or hyphen between: "five lakh") they make a
 * PAY FIGURE, refused in every sentence.
 */
export const PAY_UNITS = ['lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'crore', 'crores', 'k'] as const;

/**
 * Time units (amendment A1b): after a number word (space or hyphen between: "sixty days",
 * "five thousand") they make an OTHER FIGURE, like any digit: refused only in a sentence that also
 * has a pay or date word or a notice phrase.
 */
export const TIME_UNITS = [
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'thousand', 'thousands',
] as const;

/** Promises, refused in every sentence. */
export const PROMISE_PATTERNS = [
  String.raw`\bpromis(?:e|es|ed|ing)\b`,
  String.raw`\bguarantee(?:s|d)?\b`,
  String.raw`\byou(?:'ll| will) (?:definitely |surely |certainly )?(?:get|be|receive) (?:the job|hired|selected|shortlisted|an offer|the role|through)\b`,
  String.raw`\byou(?:'re| are) (?:selected|hired|shortlisted)\b`,
  String.raw`\byou(?:'ve| have) passed\b`,
] as const;

function phrase(text: string): string {
  return text.split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(String.raw`\s+`);
}

function wordListRe(words: readonly string[]): RegExp {
  return new RegExp(String.raw`\b(?:` + words.map(phrase).join('|') + String.raw`)\b`, 'u');
}

const PAY_DATE_RE = wordListRe([...PAY_DATE_WORDS, ...NOTICE_PHRASES]);
const OFFER_RE = wordListRe(OFFER_PHRASES);
const COMMITMENT_RE = wordListRe(COMMITMENT_PHRASES);
const CURRENCY_CODE_RE = wordListRe(CURRENCY_CODES);
const PAY_UNIT_ALT = PAY_UNITS.join('|');
const NUMBER_WORD_ALT = NUMBER_WORDS.join('|');
// Digits (with "," or "." inside, "12.5", "1,50,000") then optional spaces or a hyphen, then a pay
// unit; or a number word, a space or hyphen, then a pay unit.
const DIGITS_PAY_UNIT_RE = new RegExp(String.raw`\p{Nd}[\p{Nd},.]*[\s-]*(?:` + PAY_UNIT_ALT + String.raw`)\b`, 'u');
const WORD_PAY_UNIT_RE = new RegExp(String.raw`\b(?:` + NUMBER_WORD_ALT + String.raw`)[\s-]+(?:` + PAY_UNIT_ALT + String.raw`)\b`, 'u');
const WORD_TIME_UNIT_RE = new RegExp(
  String.raw`\b(?:` + NUMBER_WORD_ALT + String.raw`)[\s-]+(?:` + TIME_UNITS.join('|') + String.raw`)\b`,
  'u',
);
const PROMISE_RE = new RegExp(PROMISE_PATTERNS.join('|'), 'u');

/**
 * A PAY FIGURE (A1b), refused in every sentence: a currency sign (\p{Sc}) or a `CURRENCY_CODES`
 * word, or a number in digits or a number word followed by a `PAY_UNITS` word.
 */
export function hasPayFigure(sentence: string): boolean {
  return /\p{Sc}/u.test(sentence)
    || CURRENCY_CODE_RE.test(sentence)
    || DIGITS_PAY_UNIT_RE.test(sentence)
    || WORD_PAY_UNIT_RE.test(sentence);
}

/**
 * Any figure (A1b): a pay figure, any digit, or a number word followed by a `TIME_UNITS` word.
 * A figure that is not a pay figure refuses a sentence only with a pay or date word in it.
 */
export function hasFigure(sentence: string): boolean {
  return hasPayFigure(sentence) || /\p{Nd}/u.test(sentence) || WORD_TIME_UNIT_RE.test(sentence);
}

/** A pay or date word (`PAY_DATE_WORDS`, or "notice" in `NOTICE_PHRASES`). */
export function hasPayDateWord(sentence: string): boolean {
  return PAY_DATE_RE.test(sentence);
}

/** A first-person offer or commitment phrase (`COMMITMENT_PHRASES`). */
export function hasCommitmentPhrase(sentence: string): boolean {
  return COMMITMENT_RE.test(sentence);
}

/** A question to the candidate: ends with "?" (closing quotes or brackets after it ignored). */
export function isQuestionSentence(sentence: string): boolean {
  return /[?\uff1f]$/u.test(sentence.trim().replace(/["'\u2019\u201d)\]]+$/u, '').trimEnd());
}

/** Sentences of `text`: split after ".", "!" or "?" followed by a space, and at line breaks. */
export function guardSentences(text: string): string[] {
  return text.split(/(?<=[.!?\uff1f])\s+|\r\n|\r|\n/u).map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * True when one folded sentence breaks the pay and dates rule (A1 with A1b), in this order:
 * 1. a pay figure: refused;
 * 2. an offer phrase: refused;
 * 3. a pay or date word (or notice phrase) together with any figure: refused;
 * 4. a pay or date word in a sentence that is not a question, or in a question with a commitment
 *    phrase: refused.
 * Anything else, including a plain number with no pay or date word, is allowed.
 */
export function sentenceStatesPayOrDates(sentence: string): boolean {
  if (hasPayFigure(sentence)) return true;
  if (OFFER_RE.test(sentence)) return true;
  if (!hasPayDateWord(sentence)) return false;
  if (hasFigure(sentence)) return true;
  return !isQuestionSentence(sentence) || hasCommitmentPhrase(sentence);
}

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
  // Split before folding collapses line breaks, then fold each sentence the same way.
  if (guardSentences(text).some((sentence) => sentenceStatesPayOrDates(fold(sentence)))) reasons.push('pay');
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
