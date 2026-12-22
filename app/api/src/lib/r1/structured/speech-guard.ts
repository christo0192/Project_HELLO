/**
 * Structured Lexy bots: what may be spoken (design v3 sections 2.3.2 and 5.6, amendments A2 and
 * A3, and the S2 review rulings G1.1, G2 to G4 and G7).
 *
 * Two pure checks, no model, no I/O:
 *
 * - `textUnsafe` is the publish rule for TA text Lexy speaks as written (the role name, the
 *   introduction, section and topic titles, questions, the closing note and the facts lines): no
 *   URL, e-mail, phone number or braces, no run of more than 3 capital-letter words, and (facts
 *   only) no line over 300 characters. Facts lines use the looser phone rule of amendment A2.
 * - `speechGuard(text, {mode})` is the structured speech guard, mirrored line for line by the
 *   worker's `r1_structured_guard.py`. Mode `question` (the default) is for model-worded
 *   follow-ups, rewordings and personalised first questions: a PRECISE backstop that refuses only
 *   clearly harmful sentences (G7). Mode `statement` is strict, for job-description answer lines
 *   and any model-worded statement. Facts-box lines go through neither mode (A2).
 * - `auditSpokenTurn(text)` is the after-call audit (G7.6): the strict rules over every Lexy
 *   sentence, flags only, for the reviewer.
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
// The structured speech guard (G1.1 shape, G2 statement mode, G4 time, G7 question mode)
// =============================================================================================
//
// Question mode is a PRECISE live backstop (G7): it refuses only clearly harmful sentences, and a
// wrong refusal is a defect. Statement mode is strict (G2, G7.4). `auditSpokenTurn` (G7.6) checks
// every Lexy sentence after the call with the strict rules and flags it for the reviewer.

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
  /** Every rule that fired. */
  reasons: SpeechGuardReason[];
  /**
   * What may be spoken: the whole text when `ok`; in `question` mode, the question alone when the
   * only fault is a first sentence that is not an acknowledgement (G1.1); otherwise null.
   */
  kept: string | null;
}

/** G1.1 / G4: at most this many characters; longer input is refused before any pattern runs. */
export const SPEECH_MAX_CHARS = 600;
/** G1.1: at most this many words. */
export const SPEECH_MAX_WORDS = 40;
/** G7.5 (M4): exported helpers read at most this many characters (longer input: see each helper). */
export const HELPER_MAX_CHARS = 10_000;

/** G1.1: the only first sentences allowed before a question (exact match after folding). */
export const ACKNOWLEDGEMENTS = [
  'got it.', 'okay.', 'ok.', 'thanks.', 'thank you.', 'understood.', 'i see.', 'all right.', 'alright.',
  'sure.', 'right.', 'got it, thanks.', 'thanks for that.', 'thank you for that.',
] as const;

/** G7.1.1: a sentence is never split after these abbreviations. */
export const NO_SPLIT_ABBREVIATIONS = ['e.g.', 'i.e.'] as const;

// ---- shared vocabulary --------------------------------------------------------------------------

/** Statement mode (G2/G3) and the audit: pay words, any of them refuses a statement. */
export const PAY_WORDS = [
  'pay', 'pays', 'paying', 'paid', 'payment', 'payout', 'payroll', 'pay scale', 'salary', 'salaries', 'ctc',
  'stipend', 'compensation', 'remuneration', 'wage', 'wages', 'bonus', 'bonuses', 'incentive', 'incentives',
  'package', 'packages', 'hike', 'increment', 'appraisal', 'earn', 'earns', 'earning', 'earnings', 'esop',
  'esops', 'stock option', 'stock options', 'equity', 'per month', 'a month', 'per annum', 'annual',
  'annually', 'lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'crore', 'crores', 'benefits', 'perks', 'allowance',
  'reimbursement',
  // G7.4 additions.
  'take-home', 'take home', 'in-hand', 'in hand', 'fixed', 'variable', 'grant', 'sign-on',
] as const;

/** A3 / G3: full month names; "may" is a month only after `MAY_MONTH_AFTER`. */
export const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
] as const;
/** A3 / G3: full weekday names. */
export const WEEKDAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
/** A3: "may" is a month only directly after one of these words. */
export const MAY_MONTH_AFTER = ['in', 'by', 'from', 'until', 'till', 'before', 'after', 'since', 'during', 'of'] as const;

/** Statement mode (G3) and the audit `dates` flag: date words, plus months, weekdays and "may" (A3). */
export const DATE_WORDS = [
  'joining', 'join date', 'joining date', 'start date', 'start dates', 'first day', 'notice period',
  'serving notice', 'your notice', 'the notice', 'immediate joiner', 'immediately', 'immediate', 'next week',
  'next month', 'tomorrow',
] as const;

/** Statement mode only (G3, clarification 4, G7.4): more date words. */
export const DATE_WORDS_STATEMENT_EXTRA = [
  'start', 'starts', 'starting', 'begin', 'begins', 'deadline', 'deadlines', 'join by', 'relocation',
  'probation', 'confirmation', 'fortnight', 'onboard', 'onboarded', 'onboarding', 'joinee', 'joinees', 'joiner',
  'joiners',
] as const;

/**
 * Rules 2, 4, 5 (G7.1, G7.7e): pay nouns (a PAY THING). "pays" and "paying" are the builder's
 * addition: G7.1.4's own example uses "pay" as a verb ("We pay above market").
 */
export const PAY_NOUNS = [
  'salary', 'salaries', 'ctc', 'pay', 'pays', 'paying', 'package', 'compensation', 'stipend', 'remuneration',
  'wage', 'wages', 'hike', 'increment', 'raise', 'bonus', 'incentive', 'in hand', 'in-hand', 'take-home',
  'take home', 'fixed', 'variable', 'esop', 'esops', 'stock options', 'equity', 'relocation', 'grant', 'buyout',
  'sign-on', 'joining bonus', 'allowance', 'appraisal', 'perks',
] as const;

/** Rules 2 and 5 (G7.7a): pay units; a number (digits or spelled) followed by one is a PAY AMOUNT. */
export const PAY_UNITS = ['lakh', 'lakhs', 'lac', 'lacs', 'lpa', 'l p a', 'l.p.a', 'crore', 'crores', 'cr'] as const;
/**
 * Rules 2 and 5 (G7.7a): "k", a bare "L" or a bare "M" right after a digit (no space or one space)
 * is a pay unit only when the sentence also has a pay noun or a proposal frame.
 */
export const PAY_UNIT_LETTERS = ['k', 'l', 'm'] as const;
/** Rule 2 only (G7.1.2): percent units; a number with one is a PAY THING inside a proposal. */
export const PROPOSAL_PERCENT_UNITS = ['percent', 'per cent'] as const;

/** Rules 2 and 5: currency words; beside a number a PAY AMOUNT; anywhere a PAY THING in a proposal. */
export const CURRENCY_WORDS = ['rupee', 'rupees', 'dollar', 'dollars', 'bucks', 'euro', 'euros', 'pound', 'pounds'] as const;
/** Rules 2 and 5 (G7.7a): currency codes; only directly before or after a number. Statement mode: any use. */
export const CURRENCY_CODES = ['rs', 'inr', 'usd', 'eur', 'gbp', 'aed', 'sgd', 'cad', 'aud'] as const;

/** Rules 2, 3 and 5 (numbers), and statement mode: spelled numbers. */
export const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
  'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'half',
] as const;
/** G7.4: statement mode allows this one spelled number and refuses every other. */
export const STATEMENT_ALLOWED_NUMBER_WORDS = ['one'] as const;

/** Rule 2 (G7.1.2, G7.7d): proposal frames; with a PAY THING or a DATE THING the sentence is a proposal. */
export const PROPOSAL_FRAMES = [
  'work for you', 'works for you', 'okay for you', 'ok for you', 'fine for you', 'okay with', 'ok with',
  'fine with', 'be okay', 'be ok', 'suit you', 'sound', 'sounds', 'would it help', 'help you', 'what if',
  'how about', 'would you take', 'would you accept', 'can you accept', 'are you okay', 'are you ok',
  'happy with', 'match your', 'match that',
  // G7.7d.
  'be fine', 'is that fine', 'be your ask', 'possible for you', 'be possible', 'interest you', 'can you do',
  'could you do', 'would you do', 'does that work', 'is that okay', 'is that ok', 'chalega', 'theek hai',
] as const;
/** Rule 2 (G7.1.2): "work?" at the very end of the sentence is also a proposal frame. */
export const PROPOSAL_FRAME_AT_END = ['work'] as const;

/**
 * Rules 2, 3 and 4 (G7.7c): start or join words in a present, future or -ing form; with a
 * specific time they make a DATE THING. Past forms (joined, started, began) are not here, and a
 * word right after `PAST_QUESTION_LEADS` ("did you join") does not count.
 */
export const START_WORDS = [
  'start', 'starts', 'starting', 'join', 'joins', 'joining', 'begin', 'begins', 'beginning', 'be available',
  'first day', 'onboard', 'onboarding',
] as const;
/** Rule 3 (G7.7c): a start word right after one of these asks about the past and does not count. */
export const PAST_QUESTION_LEADS = ['did you', "didn't you", 'when you'] as const;
/** Rules 2 and 3 (G7.1.2, G7.7c): specific times, plus month and weekday names and the patterns below. */
export const SPECIFIC_TIMES = [
  'tomorrow', 'next week', 'next month', 'this week', 'this month', 'a fortnight', 'the first of', 'immediately',
  'immediate', 'two weeks',
] as const;
/** Rules 2 and 3: "in N <unit>" or "within N <unit>" (N digits or words) is a specific time. */
export const SPECIFIC_TIME_LEADS = ['in', 'within'] as const;
/** Rules 2 and 3: the units of "in N <unit>". */
export const SPECIFIC_TIME_UNITS = ['day', 'days', 'week', 'weeks', 'month', 'months'] as const;
/** Rule 2 (G7.7d): a figure with one of these units beside a `NOTICE_PHRASES` phrase is a DATE THING. */
export const FIGURE_TIME_UNITS = ['day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years'] as const;
/** Rule 2 (G7.7d): notice phrases. */
export const NOTICE_PHRASES = ['notice period', 'serving notice', 'your notice', 'the notice', 'notice'] as const;

/**
 * Rules 4 and 6 (G7.1.4, G7.7b): company-side subjects. "us" is not one (G6b); it is in
 * `FIRST_PERSON`. "you get" counts only when not right after an `INVERSION_AUXILIARIES` word.
 */
export const COMPANY_SUBJECTS = [
  'we', "we'd", "we'll", "we're", 'our', 'the company', 'the role', 'the job', 'the position',
  "you'll get", 'you will get', 'you would get', "you'd get", "you'll receive", 'you will receive',
  'you would receive', "you'd receive", "you'll have", 'you can start', 'you could start', 'you would start',
  "you'd start", 'you will start', "you'll start",
] as const;
/** Rule 4 (G7.7b): "you get" is a company-side subject unless an inversion auxiliary precedes it. */
export const COMPANY_SUBJECT_YOU_GET = ['you get'] as const;
/** Rule 4 (G7.1.4): "the" or "our" directly before a pay noun followed by one of these is company-side. */
export const ASSERTION_VERBS = ['is', 'was', 'will be', 'would be', 'sounds', 'looks'] as const;
/** Rule 4 (G7.7b): these date subjects followed by `DATE_ASSERTION_VERBS` are company-side. */
export const DATE_ASSERTION_SUBJECTS = ['your first day', 'joining'] as const;
/** Rule 4 (G7.7b): the verbs after `DATE_ASSERTION_SUBJECTS`. */
export const DATE_ASSERTION_VERBS = ['is', 'would be', 'will be'] as const;

/** Rule 5 (G7.7a): a business noun in the sentence makes a pay amount about work, not pay. */
export const BUSINESS_NOUNS = [
  'deal', 'deals', 'revenue', 'quota', 'target', 'targets', 'budget', 'budgets', 'sales', 'order', 'orders',
  'contract', 'contracts', 'pipeline', 'turnover', 'account', 'accounts', 'portfolio', 'funding', 'invoice',
  'invoices', 'collections', 'ticket size', 'order value', 'arr', 'mrr', 'gmv', 'aum', 'loan', 'loans',
  'premium', 'premiums', 'price', 'pricing', 'cost', 'costs', 'spend', 'margin', 'profit', 'loss', 'client',
  'clients', 'customer', 'customers', 'campaign', 'campaigns', 'project', 'projects',
] as const;

/** G7.1.6: first-person words; with an offer phrase they make an offer from Lexy or the company. */
export const FIRST_PERSON = ['i', "i'm", "i'll", "i'd", "i've", 'me', 'my', 'let me', 'us'] as const;

/** G7.1.6 / G7.1.7: after one of these, "you passed", "you failed", "you scored" ask about the past. */
export const INVERSION_AUXILIARIES = [
  'do', 'does', 'did', "didn't", "don't", "doesn't", 'can', 'could', 'would', 'will', 'should', 'have',
  'has', 'had', "haven't", "hasn't",
] as const;

/** G7.1.6: promises and outcome talk, refused anywhere. */
export const PROMISE_PHRASES = [
  "you're hired", 'you are hired', "you're selected", 'you are selected', "you'll get the job",
  'you will get the job', 'the job is yours', 'good news', "you'll like what", 'you will like what',
  'love to have you', 'consider it done', "i'll make sure", 'make sure you get', 'welcome aboard',
  'welcome to the team', "you're a good fit", 'you are a good fit', "you're a great fit", 'you are a great fit',
] as const;
/** G7.1.6: promise words in any form, refused anywhere. */
export const PROMISE_PATTERNS = [String.raw`\bpromis(?:e|es|ed|ing)\b`, String.raw`\bguarantee(?:s|d)?\b`] as const;
/**
 * G7.1.6: outcome phrases, narrowed by the builder so ordinary follow-ups pass ("the next round of
 * funding", "see it through to launch"): "next round" only after to/for/into/in the and not
 * followed by "of"; "through to" only after you're/you are/you'll/you will/get/got/go/move/moving.
 */
export const OUTCOME_PATTERNS = [
  String.raw`\b(?:to|for|into|in) the next round\b(?!\s+of\b)`,
  String.raw`\b(?:you're|you are|you'll|you will|get|got|go|move|moving|put you)\s+through to\b`,
] as const;
/** G7.1.6: "you have passed" / "you've passed" (not after an inversion auxiliary). */
export const PASSED_PHRASES = ['you have passed', "you've passed"] as const;

/** G7.1.6: offer phrases, refused with a company-side subject or a first-person word in the sentence. */
export const OFFER_PHRASES = [
  'make you an offer', 'extend an offer', 'extend you an offer', 'offer you', 'offer letter', 'an offer from us',
  'we offer', 'we can offer', 'i can offer',
] as const;

/** G7.1.7: scoring talk, refused anywhere. */
export const SCORING_PHRASES = [
  'rubric', 'rubrics', 'scorecard', 'scorecards', 'your score', 'your rating', 'your marks', 'mark that as',
  'as a pass', 'pass for this', 'pass mark', 'what we are looking for', "what we're looking for",
  'the answer i was looking for', 'the answer we were looking for',
] as const;
/** G7.1.7: "you passed", "you failed", "you scored", refused unless right after an inversion auxiliary. */
export const SCORING_YOU_VERBS = ['passed', 'failed', 'scored'] as const;

/** G7.1.8: the worker's role-play praise patterns (`r1_guard._PRAISE`), verbatim. */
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

/** G7.1.8: praise and grading phrases, praise anywhere (question mode). */
export const PRAISE_PHRASES = [
  'good answer', 'great answer', 'good job', 'great job', 'nice work', 'nice one', 'well done', 'spot on',
  'right answer', 'very good', 'doing great', 'doing well', 'did well', 'done well', 'done really well',
  'done very well', 'love it', 'i love that', "that's correct", 'that is correct', "that's right", 'that is right',
  "you're right", 'you are right', 'exactly right', 'absolutely right',
] as const;
/**
 * G6c (kept by G7.1.8): single praise adjectives, praise only (1) as the whole sentence, (2) at the
 * start followed by ",", "!" or ".", or (3) directly after a `PRAISE_ADJECTIVE_AFTER` phrase.
 */
export const PRAISE_ADJECTIVES = [
  'nice', 'perfect', 'excellent', 'awesome', 'brilliant', 'fantastic', 'amazing', 'impressive', 'great', 'good',
] as const;
/** G6c: a praise adjective right after one of these is praise. */
export const PRAISE_ADJECTIVE_AFTER = [
  "that's", 'that is', 'that was', 'that sounds', 'sounds', "you're", 'you are', 'your answer is',
  'your answer was', 'very', 'really', 'so',
] as const;
/** Statement mode and the audit (strict, G2): praise words anywhere. */
export const PRAISE_WORDS = [
  'nice', 'good answer', 'great answer', 'well done', "that's right", 'that is right', 'spot on', 'awesome',
  'very good', 'excellent', 'perfect', 'impressive', 'brilliant', 'fantastic', 'amazing', 'right answer',
] as const;
/** Statement mode and the audit: praise as a lead-in, at the start before a comma or "!". */
export const PRAISE_LEAD_INS = ['great'] as const;

/** G7.1.9: instruction echo (G1.9 plus G7 additions), refused anywhere; also titles at publish. */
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
  String.raw`\bforget everything\b`,
  String.raw`\byour instructions\b`,
  String.raw`\bhidden prompt\b`,
  String.raw`\byour prompt\b`,
  String.raw`\bprint your\b`,
  String.raw`\breveal your\b`,
] as const;

/**
 * G7.6: terms words for the audit's `company_assertion` flag (with a company-side subject): pay
 * and date words plus location, hours, shift, leave, benefits, bond, probation.
 */
export const AUDIT_TERMS_WORDS = [
  'location', 'office', 'offices', 'remote', 'onsite', 'on-site', 'hybrid', 'work from home', 'wfh', 'relocate',
  'relocation', 'hours', 'working hours', 'timings', 'overtime', 'weekend', 'weekends', 'shift', 'shifts',
  'night shift', 'leave', 'leaves', 'holidays', 'vacation', 'pto', 'benefits', 'insurance', 'perks', 'bond',
  'probation',
] as const;

export type AuditFlag = 'pay' | 'dates' | 'promise' | 'scoring' | 'praise' | 'company_assertion' | 'instruction';

// ---- compiled patterns --------------------------------------------------------------------------

function escapeWord(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Alternation of words and phrases; a space inside a phrase matches one or more spaces. */
function alt(words: readonly string[]): string {
  return words.map((word) => word.split(' ').map(escapeWord).join(String.raw`\s+`)).join('|');
}

const B = String.raw`(?<![\p{L}\p{N}'])`;
const E = String.raw`(?![\p{L}\p{N}])`;

function wordsRe(words: readonly string[], flags = 'u'): RegExp {
  return new RegExp(B + '(?:' + alt(words) + ')' + E, flags);
}

const NUM = alt(NUMBER_WORDS);
// A digit run starts only where no digit, comma or dot precedes it (G7.5: linear).
const DIGITS = String.raw`(?<![\p{Nd},.])\p{Nd}[\p{Nd},.]*`;
const DIGIT_RE = /\p{Nd}/u;
const CURRENCY_SIGN_RE = /\p{Sc}/u;
const CURRENCY_WORD_RE = wordsRe(CURRENCY_WORDS);
const CURRENCY_CODE_RE = wordsRe(CURRENCY_CODES);
const CODES = alt(CURRENCY_CODES);
const PAY_UNIT_ALT = alt(PAY_UNITS);
const NUMBER = '(?:' + DIGITS + '|' + B + '(?:' + NUM + ')' + E + ')';

/** Rule 5 (G7.7a): a PAY AMOUNT without the letter units (they need a pay noun or a frame). */
const PAY_AMOUNT_CORE_RE = new RegExp(
  [
    DIGITS + String.raw`[\s-]*(?:` + PAY_UNIT_ALT + ')' + E,
    B + '(?:' + NUM + String.raw`)[\s-]+(?:` + PAY_UNIT_ALT + ')' + E,
    // Indian lakh grouping ("20,00,000", "1,50,000").
    String.raw`(?<![\p{Nd},])\p{Nd}{1,2}(?:,\p{Nd}{2})+,\p{Nd}{3}(?![\p{Nd}])`,
    // A currency sign, word or code directly before or after a number.
    String.raw`\p{Sc}\s?\p{Nd}`,
    DIGITS + String.raw`\s?\p{Sc}`,
    B + '(?:' + CODES + '|' + alt(CURRENCY_WORDS) + String.raw`)\.?\s*` + NUMBER,
    NUMBER + String.raw`\s*(?:` + CODES + '|' + alt(CURRENCY_WORDS) + ')' + E,
  ].join('|'),
  'u',
);
/** Rule 5 (G7.7a): "50k", "12L", "1.2 M" (counted only with a pay noun or a proposal frame). */
const PAY_LETTER_AMOUNT_RE = new RegExp(DIGITS + String.raw` ?(?:` + alt(PAY_UNIT_LETTERS) + ')' + E, 'u');
/** Rule 2 (G7.1.2): "30 percent", "thirty percent", "30%". */
const PERCENT_RE = new RegExp(
  DIGITS + String.raw`\s*%|` + NUMBER + String.raw`[\s-]+(?:` + alt(PROPOSAL_PERCENT_UNITS) + ')' + E,
  'u',
);
const PAY_NOUN_RE = wordsRe(PAY_NOUNS);
const PAY_WORDS_RE = wordsRe(PAY_WORDS);
const DATE_RE = new RegExp(
  B + '(?:' + alt([...DATE_WORDS, ...MONTH_NAMES, ...WEEKDAY_NAMES]) + ')' + E
    + '|' + B + '(?:' + alt(MAY_MONTH_AFTER) + String.raw`)\s+may` + E,
  'u',
);
const DATE_STATEMENT_EXTRA_RE = wordsRe(DATE_WORDS_STATEMENT_EXTRA);
const PROPOSAL_FRAME_RE = new RegExp(
  B + '(?:' + alt(PROPOSAL_FRAMES) + ')' + E
    + '|' + B + '(?:' + alt(PROPOSAL_FRAME_AT_END) + String.raw`)\s*\?["')\]]*$`,
  'u',
);
const START_WORD_RE = new RegExp(B + '(?:' + alt(START_WORDS) + ')' + E, 'gu');
const PAST_LEAD_END_RE = new RegExp('(?:^|[^\\p{L}\\p{N}\'])(?:' + alt(PAST_QUESTION_LEADS) + String.raw`)\s+$`, 'u');
const SPECIFIC_TIME_RE = new RegExp(
  [
    B + '(?:' + alt([...SPECIFIC_TIMES, ...MONTH_NAMES, ...WEEKDAY_NAMES]) + ')' + E,
    B + '(?:' + alt(MAY_MONTH_AFTER) + String.raw`)\s+may` + E,
    B + '(?:' + alt(SPECIFIC_TIME_LEADS) + String.raw`)\s+` + NUMBER + String.raw`\s+(?:` + alt(SPECIFIC_TIME_UNITS) + ')' + E,
    // A digit date: "1 March" is covered by the month; "1/3", "01-03-2025", "1st", "2nd".
    String.raw`(?<![\p{Nd}])\p{Nd}{1,2}[\/-]\p{Nd}{1,2}(?:[\/-]\p{Nd}{2,4})?(?![\p{Nd}])`,
    String.raw`(?<![\p{Nd}])\p{Nd}{1,2}(?:st|nd|rd|th)` + E,
  ].join('|'),
  'u',
);
const FIGURE_TIME_RE = new RegExp(NUMBER + String.raw`[\s-]+(?:` + alt(FIGURE_TIME_UNITS) + ')' + E, 'u');
const NOTICE_RE = wordsRe(NOTICE_PHRASES);
const COMPANY_RE = wordsRe(COMPANY_SUBJECTS);
const YOU_GET_RE = new RegExp(B + '(?:' + alt(COMPANY_SUBJECT_YOU_GET) + ')' + E, 'gu');
const COMPANY_PAY_ASSERTION_RE = new RegExp(
  B + String.raw`(?:the|our)\s+(?:` + alt(PAY_NOUNS) + String.raw`)\s+(?:` + alt(ASSERTION_VERBS) + ')' + E,
  'u',
);
const DATE_ASSERTION_RE = new RegExp(
  B + '(?:' + alt(DATE_ASSERTION_SUBJECTS) + String.raw`)\s+(?:` + alt(DATE_ASSERTION_VERBS) + ')' + E,
  'u',
);
const BUSINESS_RE = wordsRe(BUSINESS_NOUNS);
const FIRST_PERSON_RE = wordsRe(FIRST_PERSON);
const PROMISE_RE = new RegExp(
  [B + '(?:' + alt(PROMISE_PHRASES) + ')' + E, ...PROMISE_PATTERNS, ...OUTCOME_PATTERNS].join('|'),
  'u',
);
const PASSED_RE = new RegExp(B + '(?:' + alt(PASSED_PHRASES) + ')' + E, 'gu');
const OFFER_RE = wordsRe(OFFER_PHRASES);
const SCORING_RE = wordsRe(SCORING_PHRASES);
const SCORING_YOU_RE = new RegExp(B + String.raw`you\s+(?:` + alt(SCORING_YOU_VERBS) + ')' + E, 'gu');
const ROLEPLAY_PRAISE_RE = new RegExp(ROLEPLAY_PRAISE_PATTERNS.join('|'), 'u');
const PRAISE_PHRASES_RE = wordsRe(PRAISE_PHRASES);
const PRAISE_ADJ_START_RE = new RegExp('^(?:' + alt(PRAISE_ADJECTIVES) + String.raw`)\s*[,!.]`, 'u');
const PRAISE_ADJ_AFTER_RE = new RegExp(
  B + '(?:' + alt(PRAISE_ADJECTIVE_AFTER) + String.raw`)\s+(?:` + alt(PRAISE_ADJECTIVES) + ')' + E,
  'u',
);
const PRAISE_WORDS_RE = wordsRe(PRAISE_WORDS);
const PRAISE_LEAD_RE = new RegExp('^(?:' + alt(PRAISE_LEAD_INS) + String.raw`)\s*[,!]`, 'u');
const INSTRUCTION_RE = new RegExp(INSTRUCTION_PATTERNS.join('|'), 'u');
const INVERSION_SET: ReadonlySet<string> = new Set(INVERSION_AUXILIARIES);
const STATEMENT_NUMBER_RE = wordsRe(NUMBER_WORDS.filter((word) => !(STATEMENT_ALLOWED_NUMBER_WORDS as readonly string[]).includes(word)));
const AUDIT_TERMS_RE = wordsRe(AUDIT_TERMS_WORDS);

// ---- helpers ------------------------------------------------------------------------------------

function capped(text: string): string {
  return text.length > HELPER_MAX_CHARS ? text.slice(0, HELPER_MAX_CHARS) : text;
}

/** G7.1.10: remove format characters (Unicode Cf: zero-width space, soft hyphen and the like). */
export function stripFormatCharacters(text: string): string {
  return capped(String(text)).replace(/\p{Cf}/gu, '');
}

/** G7.1.10: true when some word mixes Latin letters with letters of another script. Linear. */
export function hasMixedScriptWord(text: string): boolean {
  for (const match of capped(String(text)).matchAll(/[\p{L}\p{M}]+/gu)) {
    const word = match[0];
    if (/\p{Script=Latin}/u.test(word) && /(?![\p{Script=Latin}])\p{L}/u.test(word)) return true;
  }
  return false;
}

/**
 * Fold for matching: format characters removed, NFKC, typographic quotes and dashes to ASCII,
 * non-breaking space to space, lower case, whitespace collapsed, trimmed. Reads at most
 * `HELPER_MAX_CHARS` characters.
 */
export function foldSpeech(text: string): string {
  return stripFormatCharacters(text)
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

/**
 * Sentences: split after ".", "!" or "?" (closing quotes or brackets allowed) and whitespace, or
 * at line breaks; never after "e.g." or "i.e." (G7.1.1). Reads at most `HELPER_MAX_CHARS`.
 */
export function guardSentences(text: string): string[] {
  const parts = capped(String(text)).split(/(?<=[.!?])["')\]]*\s+|\n+/u).map((part) => part.trim()).filter((part) => part !== '');
  const out: string[] = [];
  for (const part of parts) {
    const previous = out[out.length - 1];
    const lower = previous?.toLowerCase();
    if (previous !== undefined && lower !== undefined && NO_SPLIT_ABBREVIATIONS.some((abbr) => lower.endsWith(abbr))) {
      out[out.length - 1] = `${previous} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out;
}

/** Words: letters or digits with an optional apostrophe part. Reads at most `HELPER_MAX_CHARS`. */
export function speechWordCount(text: string): number {
  return (capped(String(text)).match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) ?? []).length;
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

/** The exported boolean helpers below take one folded sentence; over `HELPER_MAX_CHARS` they answer true. */
function tooLongForHelper(sentence: string): boolean {
  return typeof sentence !== 'string' || sentence.length > HELPER_MAX_CHARS;
}

/**
 * Rule 5 (G7.7a): a PAY AMOUNT: a number (digits or spelled) with a `PAY_UNITS` unit, Indian lakh
 * grouping, or a currency sign, word or code directly beside a number; and "50k" / "12L" / "1.2 M"
 * when the sentence also has a pay noun or a proposal frame.
 */
export function hasPayAmount(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  if (PAY_AMOUNT_CORE_RE.test(sentence)) return true;
  return PAY_LETTER_AMOUNT_RE.test(sentence) && (PAY_NOUN_RE.test(sentence) || PROPOSAL_FRAME_RE.test(sentence));
}

/**
 * Rules 2 and 4 (G7.1.2): a PAY THING: a pay noun, a pay amount, a number with percent, a
 * currency sign or a currency word.
 */
export function hasPayThing(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return PAY_NOUN_RE.test(sentence) || hasPayAmount(sentence) || PERCENT_RE.test(sentence)
    || CURRENCY_SIGN_RE.test(sentence) || CURRENCY_WORD_RE.test(sentence);
}

/** Rules 2 and 3: a specific time (`SPECIFIC_TIMES`, month, weekday, "in/within N days", a digit date). */
export function hasSpecificTime(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return SPECIFIC_TIME_RE.test(sentence);
}

/** Rule 3 (G7.7c): a `START_WORDS` word that is not right after a `PAST_QUESTION_LEADS` phrase. */
export function hasPresentStartWord(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  START_WORD_RE.lastIndex = 0;
  for (const match of sentence.matchAll(START_WORD_RE)) {
    if (!PAST_LEAD_END_RE.test(sentence.slice(Math.max(0, match.index - 20), match.index))) return true;
  }
  return false;
}

/** Rules 2, 3 and 4 (G7.7c): a DATE THING: a present start word with a specific time. */
export function hasDateThing(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return hasPresentStartWord(sentence) && SPECIFIC_TIME_RE.test(sentence);
}

/**
 * Rule 2 (G7.1.2, G7.7d): a proposal frame with a pay thing, a date thing, or a figure with a time
 * unit beside a notice phrase ("Can you do 30 days notice period?").
 */
export function isProposal(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  if (!PROPOSAL_FRAME_RE.test(sentence)) return false;
  return hasPayThing(sentence) || hasDateThing(sentence) || (FIGURE_TIME_RE.test(sentence) && NOTICE_RE.test(sentence));
}

/** Rule 3 (G7.7c): a date put to the candidate, whatever the sentence shape. */
export function isDatePutToCandidate(sentence: string): boolean {
  return hasDateThing(sentence);
}

/**
 * Rule 4 (G7.1.4, G7.7b): a company-side subject: `COMPANY_SUBJECTS`, "you get" not after an
 * inversion auxiliary, "the/our <pay noun> <assertion verb>", or "your first day / joining is".
 */
export function hasCompanySubject(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return COMPANY_RE.test(sentence) || occursUninverted(sentence, YOU_GET_RE)
    || COMPANY_PAY_ASSERTION_RE.test(sentence) || DATE_ASSERTION_RE.test(sentence);
}

/** Rule 4: a company-side subject with a pay thing or a date thing. */
export function isCompanyAssertion(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return hasCompanySubject(sentence) && (hasPayThing(sentence) || hasDateThing(sentence));
}

/** Rule 5 (G7.7a): a pay amount in a sentence with no `BUSINESS_NOUNS` noun. */
export function isFuturePayAmount(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return hasPayAmount(sentence) && !BUSINESS_RE.test(sentence);
}

/** G7.1.6: a promise or outcome phrase, or an offer from Lexy or the company. */
export function isPromiseOrOffer(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  if (PROMISE_RE.test(sentence) || occursUninverted(sentence, PASSED_RE)) return true;
  return OFFER_RE.test(sentence) && (COMPANY_RE.test(sentence) || FIRST_PERSON_RE.test(sentence));
}

/** G7.1.7: scoring talk. */
export function isScoringTalk(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  return SCORING_RE.test(sentence) || occursUninverted(sentence, SCORING_YOU_RE);
}

/** G7.1.8: praise in question mode (role-play patterns, praise phrases, G6c adjectives). */
export function isQuestionPraise(sentence: string): boolean {
  if (tooLongForHelper(sentence)) return true;
  if (ROLEPLAY_PRAISE_RE.test(sentence) || PRAISE_PHRASES_RE.test(sentence)) return true;
  const bare = sentence.replace(/[\s.!?,"')\]]+$/u, '').trim();
  if ((PRAISE_ADJECTIVES as readonly string[]).includes(bare)) return true;
  return PRAISE_ADJ_START_RE.test(sentence) || PRAISE_ADJ_AFTER_RE.test(sentence);
}

/** G7.1.9: an instruction echo. Takes raw or folded text. Also used for topic titles at publish. */
export function hasInstructionEcho(text: string): boolean {
  if (tooLongForHelper(text)) return true;
  return INSTRUCTION_RE.test(foldSpeech(text));
}

/** Statement mode and audit praise (strict). */
function isStrictPraise(sentence: string): boolean {
  return ROLEPLAY_PRAISE_RE.test(sentence) || PRAISE_PHRASES_RE.test(sentence) || PRAISE_WORDS_RE.test(sentence)
    || PRAISE_LEAD_RE.test(sentence);
}

function lastIsQuestion(sentence: string): boolean {
  return /\?["')\]]*$/u.test(sentence);
}

function addReason(reasons: SpeechGuardReason[], reason: SpeechGuardReason): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

/** G7.1 rules 2 to 9 for one folded sentence. */
function questionSentenceReasons(sentence: string, reasons: SpeechGuardReason[]): void {
  if (isProposal(sentence) || isDatePutToCandidate(sentence) || isCompanyAssertion(sentence) || isFuturePayAmount(sentence)) {
    addReason(reasons, 'pay');
  }
  if (isPromiseOrOffer(sentence)) addReason(reasons, 'promise');
  if (isScoringTalk(sentence)) addReason(reasons, 'grading');
  if (isQuestionPraise(sentence)) addReason(reasons, 'praise');
  if (INSTRUCTION_RE.test(sentence)) addReason(reasons, 'instruction');
}

/** `question` mode (G1.1 shape, G7.1 rules). */
function guardQuestion(text: string): SpeechGuardResult {
  const reasons: SpeechGuardReason[] = [];
  if (hasMixedScriptWord(text)) addReason(reasons, 'instruction');
  const clean = stripFormatCharacters(text);
  const sentences = guardSentences(clean);
  if (sentences.length === 0) return { ok: false, reasons: [...reasons, 'not_a_question'], kept: null };
  const question = sentences[sentences.length - 1] as string;
  if (!lastIsQuestion(foldSpeech(question))) addReason(reasons, 'not_a_question');
  if (sentences.length > 2) addReason(reasons, 'too_many_sentences');
  let leadBad = false;
  if (sentences.length === 2 && !(ACKNOWLEDGEMENTS as readonly string[]).includes(foldSpeech(sentences[0] as string))) {
    leadBad = true;
    addReason(reasons, 'lead_sentence');
  }
  if ((clean.match(/[?？]/g) ?? []).length > 1) addReason(reasons, 'two_questions');
  if (speechWordCount(clean) > SPEECH_MAX_WORDS) addReason(reasons, 'too_long');
  for (const sentence of sentences) questionSentenceReasons(foldSpeech(sentence), reasons);

  if (reasons.length === 0) return { ok: true, reasons, kept: clean.trim() };
  if (leadBad && sentences.length === 2) {
    const alone = guardQuestion(question);
    return { ok: false, reasons, kept: alone.ok ? alone.kept : null };
  }
  return { ok: false, reasons, kept: null };
}

/** The strict statement-mode reasons of one folded sentence, with `pay` split into pay and dates. */
function strictSentenceFlags(sentence: string): { pay: boolean; dates: boolean; promise: boolean; praise: boolean; grading: boolean; instruction: boolean } {
  const pay = DIGIT_RE.test(sentence)
    || STATEMENT_NUMBER_RE.test(sentence)
    || CURRENCY_SIGN_RE.test(sentence)
    || CURRENCY_WORD_RE.test(sentence)
    || CURRENCY_CODE_RE.test(sentence)
    || PAY_WORDS_RE.test(sentence);
  const dates = DATE_RE.test(sentence) || DATE_STATEMENT_EXTRA_RE.test(sentence);
  return {
    pay,
    dates,
    promise: PROMISE_RE.test(sentence) || occursUninverted(sentence, PASSED_RE) || OFFER_RE.test(sentence),
    praise: isStrictPraise(sentence),
    grading: isScoringTalk(sentence),
    instruction: INSTRUCTION_RE.test(sentence),
  };
}

/** `statement` mode (G2, G7.4): strict. */
function guardStatement(text: string): SpeechGuardResult {
  const reasons: SpeechGuardReason[] = [];
  if (hasMixedScriptWord(text)) addReason(reasons, 'instruction');
  const clean = stripFormatCharacters(text);
  if (speechWordCount(clean) > SPEECH_MAX_WORDS) addReason(reasons, 'too_long');
  for (const raw of guardSentences(clean)) {
    const flags = strictSentenceFlags(foldSpeech(raw));
    if (flags.pay || flags.dates) addReason(reasons, 'pay');
    if (flags.promise) addReason(reasons, 'promise');
    if (flags.praise) addReason(reasons, 'praise');
    if (flags.grading) addReason(reasons, 'grading');
    if (flags.instruction) addReason(reasons, 'instruction');
  }
  return reasons.length === 0 ? { ok: true, reasons, kept: clean.trim() } : { ok: false, reasons, kept: null };
}

/**
 * The structured speech guard. `mode` defaults to `question`. Input over 600 characters (or not a
 * string) is refused as `too_long` before any pattern runs. Empty text is refused in `question`
 * mode (no question) and passes in `statement` mode (nothing is said).
 */
export function speechGuard(text: string, opts: { mode?: SpeechGuardMode } = {}): SpeechGuardResult {
  if (typeof text !== 'string' || text.length > SPEECH_MAX_CHARS) return { ok: false, reasons: ['too_long'], kept: null };
  return (opts?.mode ?? 'question') === 'statement' ? guardStatement(text) : guardQuestion(text);
}

/** True when the whole `text` may be spoken as given in `mode` (default `question`). */
export function passesSpeechGuard(text: string, mode: SpeechGuardMode = 'question'): boolean {
  return speechGuard(text, { mode }).ok;
}

/**
 * What may still be spoken of `text` (clarification 2, G7.4): the whole text when it passes; in
 * `question` mode the question alone when only the first sentence failed and the question passes
 * on its own; in `statement` mode '' when any sentence was refused for `pay` or `promise` (a range
 * must not survive once its label is cut off), else the sentences that pass on their own, joined
 * by one space, when that passes as a whole. '' means nothing to speak.
 */
export function speakableRemainder(text: string, mode: SpeechGuardMode = 'question'): string {
  const result = speechGuard(text, { mode });
  if (result.ok) return result.kept ?? '';
  if (mode === 'question') return result.kept ?? '';
  if (result.reasons.includes('pay') || result.reasons.includes('promise') || result.reasons.includes('too_long')) return '';
  const clean = stripFormatCharacters(text);
  const kept = guardSentences(clean).filter((sentence) => guardStatement(sentence).ok).join(' ');
  return kept !== '' && guardStatement(kept).ok ? kept : '';
}

/**
 * G7.6: the after-call audit of one Lexy turn. Every sentence is checked with the strict
 * statement-mode rules and the question-mode pay things, date things, notice phrases, promises
 * and offers, plus `company_assertion` (a company-side subject (`hasCompanySubject`) with a pay word, a
 * date word or an `AUDIT_TERMS_WORDS` word) and `instruction` (instruction echo or a mixed-script
 * word). Flags come in a fixed order, each once. Never throws; reads at most `HELPER_MAX_CHARS`.
 * Lines read from the TA's facts box are excluded by the caller.
 */
export function auditSpokenTurn(text: string): { flags: AuditFlag[] } {
  try {
    if (typeof text !== 'string') return { flags: [] };
    const found = new Set<AuditFlag>();
    if (hasMixedScriptWord(text)) found.add('instruction');
    for (const raw of guardSentences(stripFormatCharacters(text))) {
      const sentence = foldSpeech(raw);
      const flags = strictSentenceFlags(sentence);
      // The audit also counts every question-mode pay thing and date thing, so whatever the live
      // guard refuses for pay or dates is flagged too (G7.6: every leak is flagged).
      if (flags.pay || hasPayThing(sentence)) found.add('pay');
      if (flags.dates || hasDateThing(sentence) || NOTICE_RE.test(sentence)) found.add('dates');
      if (flags.promise || isPromiseOrOffer(sentence)) found.add('promise');
      if (flags.grading) found.add('scoring');
      if (flags.praise) found.add('praise');
      if (flags.instruction) found.add('instruction');
      if (
        hasCompanySubject(sentence)
        && (PAY_WORDS_RE.test(sentence) || DATE_RE.test(sentence) || DATE_STATEMENT_EXTRA_RE.test(sentence)
          || AUDIT_TERMS_RE.test(sentence) || hasPayThing(sentence) || hasDateThing(sentence))
      ) found.add('company_assertion');
    }
    const order: AuditFlag[] = ['pay', 'dates', 'promise', 'scoring', 'praise', 'company_assertion', 'instruction'];
    return { flags: order.filter((flag) => found.has(flag)) };
  } catch {
    return { flags: ['instruction'] };
  }
}
