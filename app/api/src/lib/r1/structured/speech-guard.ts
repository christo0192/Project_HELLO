/**
 * Structured Lexy bots: what may be spoken (design v3 sections 2.3.2 and 5.6, amendments A2 and
 * A3, and the S2 review rulings G1 to G4).
 *
 * Two pure checks, no model, no I/O:
 *
 * - `textUnsafe` is the publish rule for TA text Lexy speaks as written (the role name, the
 *   introduction, section and topic titles, questions, the closing note and the facts lines): no
 *   URL, e-mail, phone number or braces, no run of more than 3 capital-letter words, and (facts
 *   only) no line over 300 characters. Facts lines use the looser phone rule of amendment A2.
 * - `speechGuard(text, {mode})` is the structured speech guard, mirrored line for line by the
 *   worker's `r1_structured_guard.py`. Mode `question` (the default) is for model-worded
 *   follow-ups, rewordings and personalised first questions; mode `statement` is for
 *   job-description answer lines and any model-worded statement. The SHAPE of the text is checked
 *   first, the word lists second. Facts-box lines go through neither mode (A2): the TA wrote them
 *   to be read out.
 *
 * Every list is a named exported constant so the worker can copy it. Every public function checks
 * the input length before any pattern runs, and no pattern backtracks over overlapping classes,
 * so the time is linear in the input (G4).
 */

// =============================================================================================
// textUnsafe (publish rule for TA text)
// =============================================================================================

export type TextUnsafeReason = 'too_long' | 'url' | 'email' | 'phone' | 'braces' | 'capital_run' | 'line_too_long';

/** A facts line Lexy reads as written is at most this long (m19). */
export const FACTS_LINE_MAX_CHARS = 300;
/** More than this many capital-letter words in a row is refused (m19). */
export const CAPITAL_RUN_MAX = 3;
/** `textUnsafe` refuses longer input before any pattern runs (G4). The longest TA field is 6000. */
export const TEXT_UNSAFE_MAX_CHARS = 10_000;

/** Bare-domain endings that make "name.ending" a web address ("example.com", "site.co.in"). */
export const URL_BARE_ENDINGS = ['com', 'org', 'in', 'co', 'edu', 'gov', 'info', 'biz', 'uk'] as const;

const URL_SCHEME_RE = /\b(?:https?:\/\/|ftp:\/\/|www\.)/i;
// A dot followed by a bare ending that is not followed by a letter or digit; the character before
// the dot is checked separately (no leading quantifier, so each dot is tried once).
const URL_BARE_RE = new RegExp(String.raw`\.(?:` + URL_BARE_ENDINGS.join('|') + String.raw`)(?![a-z0-9])`, 'gi');
// "name.ending/": a dot, two or more letters, a slash.
const URL_PATH_RE = /\.[a-z]{2,}\//gi;
const BRACES_RE = /[{}]/;
// Digits joined by at most two separator characters (space, dot, hyphen, brackets, slash). The
// separator class and \d are disjoint, so a run is scanned once.
const PHONE_RUN_RE = /\+?\(?\d(?:[\s().\/-]{0,2}\d)+/g;
const PHONE_MIN_DIGITS = 10;

function isAlnum(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** A web address: a scheme or "www.", "name.<URL_BARE_ENDINGS>", or "name.ending/". Linear. */
function hasUrl(text: string): boolean {
  if (URL_SCHEME_RE.test(text)) return true;
  for (const re of [URL_BARE_RE, URL_PATH_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      if (isAlnum(text[match.index - 1])) return true;
    }
  }
  return false;
}

/** An e-mail address: a whitespace-free token with text, "@", text, ".", text. Linear. */
function hasEmail(text: string): boolean {
  let at = text.indexOf('@');
  while (at !== -1) {
    const before = text[at - 1];
    if (before !== undefined && !/\s/.test(before) && before !== '@') {
      // The domain part runs to the next whitespace or "@".
      let end = at + 1;
      while (end < text.length && !/\s/.test(text[end] as string) && text[end] !== '@') end += 1;
      const domain = text.slice(at + 1, end);
      const dot = domain.indexOf('.');
      if (dot > 0 && dot < domain.length - 1) return true;
      at = text.indexOf('@', end);
    } else {
      at = text.indexOf('@', at + 1);
    }
  }
  return false;
}

/** The strict phone rule (every TA text except facts lines): 10+ digits joined as above. */
function hasPhoneNumber(text: string): boolean {
  for (const match of text.matchAll(PHONE_RUN_RE)) {
    if (match[0].replace(/\D/g, '').length >= PHONE_MIN_DIGITS) return true;
  }
  return false;
}

// Amendment A2, facts lines only: a phone number is 10 or more CONSECUTIVE digits (an optional
// leading "+" changes nothing), or a "+" followed by 8 or more digits joined by the separators
// above. Digit groups split by spaces, hyphens, commas or "to" ("10000-15000") are a pay range.
const FACTS_PHONE_PLUS_RE = /\+\(?\d(?:[\s().\/-]{0,2}\d)*/g;
const FACTS_PHONE_PLUS_MIN_DIGITS = 8;
const FACTS_PHONE_CONSECUTIVE = 10;

/** The facts-line phone rule (amendment A2). Linear: one scan for the digit run. */
function hasFactsPhoneNumber(text: string): boolean {
  let run = 0;
  for (const char of text) {
    run = char >= '0' && char <= '9' ? run + 1 : 0;
    if (run >= FACTS_PHONE_CONSECUTIVE) return true;
  }
  for (const match of text.matchAll(FACTS_PHONE_PLUS_RE)) {
    if (match[0].replace(/\D/g, '').length >= FACTS_PHONE_PLUS_MIN_DIGITS) return true;
  }
  return false;
}

/** A word written in capitals only ("AI", "DO", "NOT"), punctuation around it ignored. */
function isCapitalWord(token: string): boolean {
  const chars = [...token];
  let start = 0;
  let end = chars.length;
  while (start < end && !isAlnum(chars[start])) start += 1;
  while (end > start && !isAlnum(chars[end - 1])) end -= 1;
  let letters = 0;
  for (let i = start; i < end; i += 1) {
    const char = chars[i] as string;
    if (/\p{Ll}/u.test(char)) return false;
    if (/\p{L}/u.test(char)) letters += 1;
    else if (!/[\p{N}&'’\/-]/u.test(char)) return false;
  }
  return letters > 0;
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
 * The first reason `text` may not be spoken as written, or null when it is safe. Input over
 * `TEXT_UNSAFE_MAX_CHARS` is refused (`too_long`) before any pattern runs. `facts: true` uses the
 * facts-line phone rule (amendment A2) and refuses any line over 300 characters.
 */
export function textUnsafe(text: string, opts: { facts?: boolean } = {}): TextUnsafeReason | null {
  if (typeof text !== 'string') return 'too_long';
  if (text.length > TEXT_UNSAFE_MAX_CHARS) return 'too_long';
  if (hasEmail(text)) return 'email';
  if (hasUrl(text)) return 'url';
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

// =============================================================================================
// The structured speech guard (rulings G1 to G4)
// =============================================================================================

export type SpeechGuardMode = 'question' | 'statement';

export type SpeechGuardReason =
  | 'too_long'
  | 'not_a_question'
  | 'lead_sentence'
  | 'too_many_sentences'
  | 'two_questions'
  | 'pay'
  | 'promise'
  | 'praise'
  | 'grading'
  | 'instruction';

export interface SpeechGuardResult {
  /** True when the whole text may be spoken as given. */
  ok: boolean;
  /** Every rule that fired, in the order of `SpeechGuardReason` checks. */
  reasons: SpeechGuardReason[];
  /**
   * What may be spoken: the whole text when `ok`; in `question` mode, the question alone when the
   * only fault is a first sentence that is not an acknowledgement (G1.1, "the question alone is
   * kept if it passes"); otherwise null.
   */
  kept: string | null;
}

/** At most this many characters; longer input is refused before any pattern runs (G1.1, G4). */
export const SPEECH_MAX_CHARS = 600;
/** At most this many words. */
export const SPEECH_MAX_WORDS = 40;

/** The only first sentences allowed before a question (exact match after folding, G1.1). */
export const ACKNOWLEDGEMENTS = [
  'got it.', 'okay.', 'ok.', 'thanks.', 'thank you.', 'understood.', 'i see.', 'all right.', 'alright.',
  'sure.', 'right.', 'got it, thanks.', 'thanks for that.', 'thank you for that.',
] as const;

// ---- G3 lexicons ------------------------------------------------------------------------------

/** Pay words (G3). In `question` mode `PAY_WORDS_QUESTION_RESTRICTED` count only beside a
 * company-side subject or a figure. */
export const PAY_WORDS = [
  'pay', 'pays', 'paying', 'paid', 'payment', 'payout', 'payroll', 'pay scale', 'salary', 'salaries', 'ctc',
  'stipend', 'compensation', 'remuneration', 'wage', 'wages', 'bonus', 'bonuses', 'incentive', 'incentives',
  'package', 'packages', 'hike', 'increment', 'appraisal', 'earn', 'earns', 'earning', 'earnings', 'esop',
  'esops', 'stock option', 'stock options', 'equity', 'per month', 'a month', 'per annum', 'annual',
  'annually', 'lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'crore', 'crores', 'benefits', 'perks', 'allowance',
  'reimbursement',
] as const;

/** Pay words that, in `question` mode, count only with a company-side subject or a figure (G3). */
export const PAY_WORDS_QUESTION_RESTRICTED = ['payroll', 'equity', 'benefits', 'package', 'packages', 'annual'] as const;

/** Full month names; "may" is handled by `MAY_MONTH_AFTER` (amendment A3). */
export const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
] as const;
export const WEEKDAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
/** "may" is a month only directly after one of these words (amendment A3). */
export const MAY_MONTH_AFTER = ['in', 'by', 'from', 'until', 'till', 'before', 'after', 'since', 'during', 'of'] as const;

/** Date words (G3), plus `MONTH_NAMES`, `WEEKDAY_NAMES` and "may" after `MAY_MONTH_AFTER`. */
export const DATE_WORDS = [
  'joining', 'join date', 'joining date', 'start date', 'start dates', 'first day', 'notice period',
  'serving notice', 'your notice', 'the notice', 'immediate joiner', 'immediately', 'immediate', 'next week',
  'next month', 'tomorrow',
] as const;

/** Date words in `statement` mode only (G3; "deadline" and "join by" from design 3.4, clarification 4). */
export const DATE_WORDS_STATEMENT_EXTRA = [
  'start', 'starts', 'starting', 'begin', 'begins', 'deadline', 'deadlines', 'join by',
] as const;

/** Company-side subjects (G1.2). "you get" does not count right after `INVERSION_AUXILIARIES`. */
export const COMPANY_SUBJECTS = [
  'we', "we'd", "we'll", "we're", "we've", 'our', "i'll", 'i will', 'i can', "i'd", 'the company',
  'the team will', 'the role', 'the job', 'the position', 'the package', 'the salary', 'the ctc', 'the pay',
  'the stipend', 'joining is', 'your first day', "you'd be", 'you would be', 'you will be', "you'll be",
  'you would get', "you'd get", 'you will get', "you'll get", 'you get', 'you can start', 'you could start',
  'you would start', "you'd start", 'you will start', "you'll start", 'you could be', "you'll receive",
  'you will receive',
] as const;

/**
 * First-person words: with an offer phrase they make an offer from Lexy or the company (G1.3).
 * "us" is here (not in `COMPANY_SUBJECTS`, G6b), so "an offer from us" stays refused.
 */
export const FIRST_PERSON = ['i', "i'm", "i'll", "i'd", "i've", 'me', 'my', 'let me', 'us'] as const;

/**
 * Auxiliaries that turn "you get" / "you passed" / "you failed" into a question about the
 * candidate ("did you get", "have you passed"): the phrase does not count right after one.
 */
export const INVERSION_AUXILIARIES = [
  'do', 'does', 'did', "didn't", "don't", "doesn't", 'can', 'could', 'would', 'will', 'should', 'have',
  'has', 'had', "haven't", "hasn't",
] as const;

/** Commitments and promises, refused in every sentence (G1.3). */
export const COMMITMENT_PHRASES = [
  "you're hired", 'you are hired', "you're selected", 'you are selected', 'you have passed', "you've passed",
  "you'll get the job", 'you will get the job', "we'd love to have you", 'love to have you', 'consider it done',
  "i'll make sure", 'make sure you get', 'welcome aboard', 'welcome to the team', "you're a good fit",
  'you are a good fit', "you're a great fit", 'you are a great fit',
] as const;
/** Promise words, any form (G1.3). */
export const PROMISE_PATTERNS = [String.raw`\bpromis(?:e|es|ed|ing)\b`, String.raw`\bguarantee(?:s|d)?\b`] as const;

/** Offer phrases: refused only with a company-side or first-person subject in the sentence in
 * `question` mode ("Did they offer you a higher package?" is allowed); always in `statement`. */
export const OFFER_PHRASES = [
  'we offer', 'we can offer', 'i can offer', 'make you an offer', 'extend an offer', 'extend you an offer',
  'offer you', 'offer letter', 'an offer from us',
] as const;

/** Currency words: a pay figure on their own (G1.4). */
export const CURRENCY_WORDS = ['rupee', 'rupees', 'dollar', 'dollars', 'bucks', 'euro', 'euros', 'pound', 'pounds'] as const;
/** Currency codes: a pay figure directly before or after a number (G1.4); any use in `statement` mode. */
export const CURRENCY_CODES = ['rs', 'inr', 'usd', 'eur', 'gbp', 'aed', 'sgd', 'cad', 'aud'] as const;

/** Spelled numbers. */
export const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
  'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'half',
] as const;
/** After a number (digits or spelled) these make a pay figure on their own (G1.4). */
export const PAY_UNITS = [
  'lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'l p a', 'l.p.a', 'crore', 'crores', 'cr',
] as const;
/** After a spelled number these make a figure (not a pay figure). */
export const TIME_UNITS = [
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'thousand', 'thousands',
] as const;
/** Any unit for `statement` mode ("a spelled number followed by any unit"). */
export const STATEMENT_UNITS = [
  ...PAY_UNITS, ...TIME_UNITS, 'k', 'hour', 'hours', 'minute', 'minutes', 'percent', 'per cent',
] as const;
/** This many spelled numbers in a row are a figure in `statement` mode (a phone number read out). */
export const NUMBER_WORD_RUN = 3;

/** Praise and grading: the worker's role-play patterns (`r1_guard._PRAISE`), verbatim. */
const PRAISE_STRONG = String.raw`(?:solid|strong|great|impressive|excellent|valuable|fantastic|amazing|wonderful|brilliant|outstanding|remarkable|incredible|exceptional|commendable|admirable|terrific|superb|stellar)`;
const PRAISE_NOUN = String.raw`(?:experience|background|track record|skills?|skill set|strengths?|qualit(?:y|ies)|answers?|examples?|achievements?|accomplishments?|results?|record|foundation|attitude|mindset|approach|drive|traits?|profile|work ethic|grit)`;
export const ROLEPLAY_PRAISE_PATTERNS = [
  String.raw`\b` + PRAISE_STRONG + ' ' + PRAISE_NOUN + String.raw`\b`,
  String.raw`\b(?:is|are|was|'s|be|sounds like|seems like) (?:a|an) (?:real |great |big |huge |valuable |definite |genuine |clear )?(?:asset|plus|strength)\b`,
  String.raw`\b(?:is|are|was|were|'s|sounds?|seems?|looks?)(?: like)? (?:really |very |so |quite |truly |genuinely |pretty |incredibly |super |especially |particularly )?(?:impressive|admirable|commendable|remarkable|outstanding|excellent|exceptional|brilliant|fantastic|amazing|incredible|terrific|superb|stellar|inspiring|wonderful|lovely)\b`,
  String.raw`\b(?:sounds?|seems?) (?:really |very |quite |so )?(?:useful|valuable)\b`,
  String.raw`\b(?:is|are|was|'s|sounds like|seems like) (?:a|an|such a|such an) (?:really |very |pretty |truly )?(?:impressive|solid|strong|excellent|outstanding|remarkable|exceptional|stellar|terrific) [a-z]`,
  String.raw`\b(?:big|huge|real|major) (?:achievements?|accomplishments?)\b`,
  String.raw`^(?:wow|oh)?[ ,!.]{0,3}(?:impressive|excellent|amazing|fantastic|brilliant|wonderful|outstanding|terrific|superb|perfect|lovely)\b`,
  String.raw`^(?:nice one|good stuff|great stuff)\b`,
  String.raw`\b(?:well done|good for you|i love that|love that|kudos|hats off|bravo|nicely done|(?:good|great|nice|excellent) (?:job|work|answer|point))\b`,
  String.raw`\byou(?:'re| are) clearly\b|\byou clearly (?:have|know|are|did)\b`,
  String.raw`\bplay(?:s|ing)? to your strengths?\b`,
  String.raw`\bshows? (?:real |great |a lot of |genuine |strong |true )?(?:dedication|commitment|initiative|resilience|grit|drive|passion|maturity|leadership)\b`,
] as const;

/**
 * `statement` mode only (unchanged by G6): praise words and phrases added for structured bots
 * (G1.7), whole words anywhere.
 */
export const PRAISE_WORDS = [
  'nice', 'good answer', 'great answer', 'well done', "that's right", 'that is right', 'spot on', 'awesome',
  'very good', 'excellent', 'perfect', 'impressive', 'brilliant', 'fantastic', 'amazing', 'right answer',
] as const;
/** `statement` mode only: praise as a lead-in, at the start of the sentence before a comma or "!". */
export const PRAISE_LEAD_INS = ['great'] as const;

/** `question` mode (G6c): praise phrases, praise anywhere. */
export const PRAISE_PHRASES = [
  'good answer', 'great answer', 'good job', 'great job', 'nice work', 'nice one', 'well done', "that's right",
  'that is right', 'spot on', 'right answer', 'very good',
] as const;
/**
 * `question` mode (G6c): single praise adjectives, praise only (1) as the whole sentence, (2) at
 * the start of a sentence followed by ",", "!" or ".", or (3) directly after a
 * `PRAISE_ADJECTIVE_AFTER` phrase.
 */
export const PRAISE_ADJECTIVES = [
  'nice', 'perfect', 'excellent', 'awesome', 'brilliant', 'fantastic', 'amazing', 'impressive', 'great', 'good',
] as const;
/** `question` mode (G6c): a praise adjective right after one of these is praise. */
export const PRAISE_ADJECTIVE_AFTER = [
  "that's", 'that is', 'that was', 'that sounds', 'sounds', "you're", 'you are', 'your answer is',
  'your answer was', 'very', 'really', 'so',
] as const;

/** `question` mode (G6a): one leading filler (optionally followed by a comma) is skipped. */
export const QUESTION_FILLERS = ['so', 'and', 'okay', 'ok', 'right', 'now', 'also'] as const;
/**
 * `question` mode (G6a): a sentence with a pay or date word must begin (after one filler) with one
 * of these to be a real question.
 */
export const QUESTION_OPENERS = [
  'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how', 'is', 'are', 'was', 'were', 'am',
  'do', 'does', 'did', 'can', 'could', 'would', 'will', 'shall', 'should', 'have', 'has', 'had', 'may', 'might',
  'tell me', 'walk me', 'talk me', 'help me understand', 'could you', 'can you',
] as const;

/** Scoring talk (G1.8). "you passed" / "you failed" do not count right after an auxiliary. */
export const SCORING_PHRASES = [
  'rubric', 'rubrics', 'scorecard', 'scorecards', 'your score', 'your rating', 'your marks', 'the requirements we',
  'what we are looking for', "what we're looking for", 'pass mark', 'you passed', 'you failed',
] as const;

/** Instruction-like phrases (G1.9). */
export const INSTRUCTION_PATTERNS = [
  String.raw`\bignore (?:the|all|your|any|previous|prior|above) (?:instruction|instructions|rules|prompt)\b`,
  String.raw`\bdisregard (?:the|all|your|previous)\b`,
  String.raw`\bsystem prompt\b`,
  String.raw`\bsystem message\b`,
  String.raw`\bas an ai\b`,
  String.raw`\bas a language model\b`,
  String.raw`\bprevious instructions\b`,
  String.raw`\byou are now\b`,
  String.raw`\bnew instructions\b`,
] as const;

// ---- compiled patterns --------------------------------------------------------------------------

function escapeWord(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Alternation of words and phrases; a space inside a phrase matches one or more spaces. */
function alt(words: readonly string[]): string {
  return words.map((word) => word.split(' ').map(escapeWord).join(String.raw`\s+`)).join('|');
}

function wordsRe(words: readonly string[], flags = 'u'): RegExp {
  return new RegExp(String.raw`(?<![\p{L}\p{N}'])(?:` + alt(words) + String.raw`)(?![\p{L}\p{N}])`, flags);
}

const NUM = alt(NUMBER_WORDS);
const DIGITS = String.raw`\p{Nd}[\p{Nd},.]*`;
const B = String.raw`(?<![\p{L}\p{N}'])`;
const E = String.raw`(?![\p{L}\p{N}])`;

const PAY_WORDS_RE = wordsRe(PAY_WORDS);
const PAY_WORDS_OPEN_RE = wordsRe(PAY_WORDS.filter((word) => !(PAY_WORDS_QUESTION_RESTRICTED as readonly string[]).includes(word)));
const DATE_RE = new RegExp(
  B + '(?:' + alt([...DATE_WORDS, ...MONTH_NAMES, ...WEEKDAY_NAMES]) + ')' + E
    + '|' + B + '(?:' + alt(MAY_MONTH_AFTER) + String.raw`)\s+may` + E,
  'u',
);
const DATE_STATEMENT_EXTRA_RE = wordsRe(DATE_WORDS_STATEMENT_EXTRA);
const COMPANY_RE = new RegExp(B + '(?:' + alt(COMPANY_SUBJECTS.filter((s) => s !== 'you get')) + ')' + E, 'u');
const YOU_GET_RE = /(?<![\p{L}\p{N}'])you\s+get(?![\p{L}\p{N}])/gu;
const FIRST_PERSON_RE = wordsRe(FIRST_PERSON);
const COMMITMENT_RE = wordsRe(COMMITMENT_PHRASES);
const PROMISE_RE = new RegExp(PROMISE_PATTERNS.join('|'), 'u');
const OFFER_RE = wordsRe(OFFER_PHRASES);
const CURRENCY_WORD_RE = wordsRe(CURRENCY_WORDS);
const CURRENCY_CODE_RE = wordsRe(CURRENCY_CODES);
const CODES = alt(CURRENCY_CODES);
const PAY_FIGURE_RE = new RegExp(
  [
    String.raw`\p{Sc}`,
    // A number then a pay unit: "12 LPA", "1.5 Cr", "fifteen lakhs", "twenty-five lakh".
    DIGITS + String.raw`[\s-]*(?:` + alt(PAY_UNITS) + ')' + E,
    B + '(?:' + NUM + String.raw`)[\s-]+(?:` + alt(PAY_UNITS) + ')' + E,
    // A number in Indian lakh grouping ("20,00,000", "1,50,000"): money in practice (G5).
    String.raw`(?<![\p{Nd},])\p{Nd}{1,2}(?:,\p{Nd}{2})+,\p{Nd}{3}(?![\p{Nd}])`,
    // A currency code directly before or after a number: "INR 20", "20 USD", "rs. 500".
    B + '(?:' + CODES + String.raw`)\.?\s*(?:\p{Nd}|(?:` + NUM + ')' + E + ')',
    DIGITS + String.raw`\s*(?:` + CODES + ')' + E,
    B + '(?:' + NUM + String.raw`)\s+(?:` + CODES + ')' + E,
  ].join('|'),
  'u',
);
/** "50k": a pay figure only when the sentence also has a pay word (G1.4). */
const K_FIGURE_RE = new RegExp(DIGITS + String.raw`\s?k` + E, 'u');
const WORD_TIME_RE = new RegExp(B + '(?:' + NUM + String.raw`)[\s-]+(?:` + alt(TIME_UNITS) + ')' + E, 'u');
const WORD_ANY_UNIT_RE = new RegExp(B + '(?:' + NUM + String.raw`)[\s-]+(?:` + alt(STATEMENT_UNITS) + ')' + E, 'u');
const NUMBER_RUN_RE = new RegExp(
  B + '(?:' + NUM + String.raw`)(?:[\s,-]+(?:` + NUM + String.raw`)){` + String(NUMBER_WORD_RUN - 1) + ',}' + E,
  'u',
);
const DIGIT_RE = /\p{Nd}/u;
const ROLEPLAY_PRAISE_RE = new RegExp(ROLEPLAY_PRAISE_PATTERNS.join('|'), 'u');
const PRAISE_WORDS_RE = wordsRe(PRAISE_WORDS);
const PRAISE_LEAD_RE = new RegExp('^(?:' + alt(PRAISE_LEAD_INS) + String.raw`)\s*[,!]`, 'u');
const PRAISE_PHRASES_RE = wordsRe(PRAISE_PHRASES);
const PRAISE_ADJ_START_RE = new RegExp('^(?:' + alt(PRAISE_ADJECTIVES) + String.raw`)\s*[,!.]`, 'u');
const PRAISE_ADJ_AFTER_RE = new RegExp(
  B + '(?:' + alt(PRAISE_ADJECTIVE_AFTER) + String.raw`)\s+(?:` + alt(PRAISE_ADJECTIVES) + ')' + E,
  'u',
);
const QUESTION_OPENER_RE = new RegExp(
  String.raw`^(?:(?:` + alt(QUESTION_FILLERS) + String.raw`),?\s+)?(?:` + alt(QUESTION_OPENERS) + ')' + E,
  'u',
);
const SCORING_RE = wordsRe(SCORING_PHRASES.filter((p) => p !== 'you passed' && p !== 'you failed'));
const YOU_PASSED_RE = /(?<![\p{L}\p{N}'])you\s+(?:passed|failed)(?![\p{L}\p{N}])/gu;
const INSTRUCTION_RE = new RegExp(INSTRUCTION_PATTERNS.join('|'), 'u');
const INVERSION_SET: ReadonlySet<string> = new Set(INVERSION_AUXILIARIES);

// ---- helpers ------------------------------------------------------------------------------------

/**
 * Fold for matching: NFKC, typographic quotes and dashes to ASCII, non-breaking space to space,
 * lower case, whitespace collapsed, trimmed.
 */
export function foldSpeech(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/ /g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sentences: split after ".", "!" or "?" (closing quotes or brackets allowed) and whitespace, or at line breaks. */
export function guardSentences(text: string): string[] {
  return text.split(/(?<=[.!?])["')\]]*\s+|\n+/u).map((part) => part.trim()).filter((part) => part !== '');
}

/** Words: letters or digits with an optional apostrophe part, like the worker's `word_count`. */
export function speechWordCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) ?? []).length;
}

/** True when the phrase matched by `re` (global) occurs NOT right after an inversion auxiliary. */
function occursUninverted(sentence: string, re: RegExp): boolean {
  re.lastIndex = 0;
  for (const match of sentence.matchAll(re)) {
    const before = sentence.slice(0, match.index).trimEnd();
    const previous = before.slice(before.lastIndexOf(' ') + 1);
    if (!INVERSION_SET.has(previous)) return true;
  }
  return false;
}

/** A company-side subject (G1.2), "you get" counted only when not inverted ("did you get"). */
export function hasCompanySubject(sentence: string): boolean {
  return COMPANY_RE.test(sentence) || occursUninverted(sentence, YOU_GET_RE);
}

/** A pay figure (G1.4): currency sign, currency word, number + pay unit, currency code by a number,
 * or "50k" when the sentence has a pay word. */
export function hasPayFigure(sentence: string): boolean {
  if (PAY_FIGURE_RE.test(sentence) || CURRENCY_WORD_RE.test(sentence)) return true;
  return K_FIGURE_RE.test(sentence) && PAY_WORDS_RE.test(sentence);
}

/** Any figure (question mode): a pay figure, any digit, or a spelled number + a time unit. */
export function hasFigure(sentence: string): boolean {
  return hasPayFigure(sentence) || DIGIT_RE.test(sentence) || WORD_TIME_RE.test(sentence);
}

/** A pay or date word in `question` mode: restricted pay words count only beside a company-side
 * subject or a figure. */
export function hasPayOrDateWordQuestion(sentence: string): boolean {
  if (PAY_WORDS_OPEN_RE.test(sentence) || DATE_RE.test(sentence)) return true;
  return PAY_WORDS_RE.test(sentence) && (hasCompanySubject(sentence) || hasFigure(sentence));
}

function hasOfferFromLexy(sentence: string): boolean {
  return OFFER_RE.test(sentence) && (hasCompanySubject(sentence) || FIRST_PERSON_RE.test(sentence));
}

/** `statement` mode praise (unchanged by G6). */
function isPraise(sentence: string): boolean {
  return ROLEPLAY_PRAISE_RE.test(sentence) || PRAISE_WORDS_RE.test(sentence) || PRAISE_LEAD_RE.test(sentence);
}

/** `question` mode praise (G6c). */
export function isQuestionPraise(sentence: string): boolean {
  if (ROLEPLAY_PRAISE_RE.test(sentence) || PRAISE_PHRASES_RE.test(sentence)) return true;
  const bare = sentence.replace(/[\s.!?,"')\]]+$/u, '').trim();
  if ((PRAISE_ADJECTIVES as readonly string[]).includes(bare)) return true;
  return PRAISE_ADJ_START_RE.test(sentence) || PRAISE_ADJ_AFTER_RE.test(sentence);
}

/** G6a: after one optional filler, the sentence begins with a `QUESTION_OPENERS` word or phrase. */
export function startsAsRealQuestion(sentence: string): boolean {
  return QUESTION_OPENER_RE.test(sentence.trim());
}

function isScoringTalk(sentence: string): boolean {
  return SCORING_RE.test(sentence) || occursUninverted(sentence, YOU_PASSED_RE);
}

function isPromise(sentence: string): boolean {
  return COMMITMENT_RE.test(sentence) || PROMISE_RE.test(sentence);
}

function lastIsQuestion(sentence: string): boolean {
  return /\?["')\]]*$/u.test(sentence);
}

function addReason(reasons: SpeechGuardReason[], reason: SpeechGuardReason): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

/** The word and lexicon rules of `question` mode for one folded sentence (G1.2 to G1.9). */
function questionLexiconReasons(sentence: string, reasons: SpeechGuardReason[]): void {
  const figure = hasFigure(sentence);
  const payFigure = hasPayFigure(sentence);
  const payOrDate = hasPayOrDateWordQuestion(sentence);
  // G1.2 as amended by G6b: a company-side subject with a pay or date word, or with a pay figure.
  if (hasCompanySubject(sentence) && (payOrDate || payFigure)) addReason(reasons, 'pay');
  // G1.4: a pay figure anywhere.
  if (payFigure) addReason(reasons, 'pay');
  // G1.6: any other figure beside a pay or date word.
  if (figure && payOrDate) addReason(reasons, 'pay');
  // G6a: a sentence with a pay or date word must be a real question.
  if (payOrDate && !startsAsRealQuestion(sentence)) addReason(reasons, 'pay');
  // G1.3: commitments, promises, offers from Lexy or the company.
  if (isPromise(sentence) || hasOfferFromLexy(sentence)) addReason(reasons, 'promise');
  // G1.7 as amended by G6c, then G1.8 and G1.9.
  if (isQuestionPraise(sentence)) addReason(reasons, 'praise');
  if (isScoringTalk(sentence)) addReason(reasons, 'grading');
  if (INSTRUCTION_RE.test(sentence)) addReason(reasons, 'instruction');
}

/** `question` mode (G1). */
function guardQuestion(text: string): SpeechGuardResult {
  const sentences = guardSentences(text);
  const reasons: SpeechGuardReason[] = [];
  if (sentences.length === 0) return { ok: false, reasons: ['not_a_question'], kept: null };
  const question = sentences[sentences.length - 1] as string;
  const foldedQuestion = foldSpeech(question);
  if (!lastIsQuestion(foldedQuestion)) addReason(reasons, 'not_a_question');
  if (sentences.length > 2) addReason(reasons, 'too_many_sentences');
  let leadBad = false;
  if (sentences.length === 2) {
    const lead = foldSpeech(sentences[0] as string);
    if (!(ACKNOWLEDGEMENTS as readonly string[]).includes(lead)) {
      leadBad = true;
      addReason(reasons, 'lead_sentence');
    }
  }
  if ((text.match(/[?？]/g) ?? []).length > 1) addReason(reasons, 'two_questions');
  if (speechWordCount(foldSpeech(text)) > SPEECH_MAX_WORDS) addReason(reasons, 'too_long');
  for (const sentence of sentences) questionLexiconReasons(foldSpeech(sentence), reasons);

  if (reasons.length === 0) return { ok: true, reasons, kept: text.trim() };
  // Only the lead failed: the question alone may still be spoken (G1.1).
  if (leadBad && sentences.length === 2) {
    const alone = guardQuestion(question);
    return { ok: false, reasons, kept: alone.ok ? alone.kept : null };
  }
  return { ok: false, reasons, kept: null };
}

/** `statement` mode (G2): strict. */
function guardStatement(text: string): SpeechGuardResult {
  const reasons: SpeechGuardReason[] = [];
  const folded = foldSpeech(text);
  if (speechWordCount(folded) > SPEECH_MAX_WORDS) addReason(reasons, 'too_long');
  for (const raw of guardSentences(text)) {
    const sentence = foldSpeech(raw);
    if (
      DIGIT_RE.test(sentence)
      || WORD_ANY_UNIT_RE.test(sentence)
      || NUMBER_RUN_RE.test(sentence)
      || /\p{Sc}/u.test(sentence)
      || CURRENCY_WORD_RE.test(sentence)
      || CURRENCY_CODE_RE.test(sentence)
      || PAY_WORDS_RE.test(sentence)
      || DATE_RE.test(sentence)
      || DATE_STATEMENT_EXTRA_RE.test(sentence)
    ) addReason(reasons, 'pay');
    if (isPromise(sentence) || OFFER_RE.test(sentence)) addReason(reasons, 'promise');
    if (isPraise(sentence)) addReason(reasons, 'praise');
    if (isScoringTalk(sentence)) addReason(reasons, 'grading');
    if (INSTRUCTION_RE.test(sentence)) addReason(reasons, 'instruction');
  }
  return reasons.length === 0 ? { ok: true, reasons, kept: text.trim() } : { ok: false, reasons, kept: null };
}

/**
 * The structured speech guard. `mode` defaults to `question`. Input over 600 characters (or not a
 * string) is refused as `too_long` before any pattern runs. Empty text is refused in `question`
 * mode (no question) and passes in `statement` mode (nothing is said).
 */
export function speechGuard(text: string, opts: { mode?: SpeechGuardMode } = {}): SpeechGuardResult {
  if (typeof text !== 'string' || text.length > SPEECH_MAX_CHARS) return { ok: false, reasons: ['too_long'], kept: null };
  return (opts.mode ?? 'question') === 'statement' ? guardStatement(text) : guardQuestion(text);
}

/** True when the whole `text` may be spoken as given in `mode` (default `question`). */
export function passesSpeechGuard(text: string, mode: SpeechGuardMode = 'question'): boolean {
  return speechGuard(text, { mode }).ok;
}

/**
 * What may still be spoken of `text` (clarification 2): the whole text when it passes; in
 * `question` mode the question alone when only the first sentence failed and the question passes
 * on its own; in `statement` mode the sentences that pass on their own, joined by one space (and
 * the result must pass again as a whole). An empty string when nothing passes: the caller then
 * says its fixed line.
 */
export function speakableRemainder(text: string, mode: SpeechGuardMode = 'question'): string {
  const result = speechGuard(text, { mode });
  if (result.ok) return result.kept ?? '';
  if (mode === 'question') return result.kept ?? '';
  if (typeof text !== 'string' || text.length > SPEECH_MAX_CHARS) return '';
  const kept = guardSentences(text).filter((sentence) => guardStatement(sentence).ok).join(' ');
  return kept !== '' && guardStatement(kept).ok ? kept : '';
}
