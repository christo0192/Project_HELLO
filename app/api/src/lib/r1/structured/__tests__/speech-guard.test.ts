/**
 * Slice S2 contract tests for `lib/r1/structured/speech-guard.ts`: the API copy of the worker's
 * structured guard (design v3 sections 4, 5.6, 9.1 S2, as amended by A1, A1b and A2), used for
 * personalised questions and job-description answer lines, plus `textUnsafe` (2.3.2, A2).
 *
 * Guard (5.6, unchanged parts): refuses praise or grading; requirements, ratings, rubric, score,
 * scorecard; more than one question; more than 40 words; instruction-like phrases.
 * Pay and dates (A1 + A1b): Lexy may ASK the candidate about their own pay, notice and dates; she never
 * STATES, OFFERS or PROMISES them.
 * - a PAY FIGURE (currency sign or code, or a number followed by lakh/lac/LPA/crore/k) refuses any sentence;
 * - another figure (a digit, or a number word + days/weeks/months/years/thousand) refuses only together
 *   with a pay or date word or a notice phrase;
 * - a pay or date word is allowed only in a question without a first-person offer or commitment phrase;
 * - promises are refused everywhere.
 */
import { describe, expect, it } from 'vitest';
import * as speechGuardModule from '../speech-guard.js';

// ---------------------------------------------------------------------------------------------
// BUILDER INTERFACE (names and shapes as reported by the builder; align here in one edit).
//   - speechGuard(text) => {ok: boolean, reasons}; passesSpeechGuard(text) => boolean
//   - textUnsafe(text, {facts?}) => reason string or null; isTextSafe(text, opts?) => boolean
//   - SPEECH_MAX_WORDS
// ---------------------------------------------------------------------------------------------
const guardExports = speechGuardModule as unknown as Record<string, unknown>;
function fn<T>(name: string): T {
  const value = guardExports[name];
  if (value === undefined) throw new Error(`export "${name}" is missing: align the interface block`);
  return value as T;
}
const refused = (text: string): boolean => fn<(t: string) => { ok: boolean }>('speechGuard')(text).ok === false;
const unsafe = (text: string, facts = false): boolean =>
  fn<(t: string, o?: { facts?: boolean }) => string | null>('textUnsafe')(text, { facts }) !== null;
// ---------------------------------------------------------------------------------------------

const words = (n: number) => {
  const pool = ['we', 'talked', 'about', 'your', 'recent', 'work', 'on', 'search', 'and', 'the', 'team'];
  return Array.from({ length: n }, (_, i) => pool[i % pool.length]).join(' ');
};

describe('allowed: ordinary interview sentences', () => {
  it.each([
    'Can you walk me through a recent project you led?',
    'Tell me about a time you changed your mind on a design.',
    'Thanks for walking me through that.',
    'What made you choose that approach?',
    'You will work with the platform team.',
    'What did you build, and why did you choose that design?',
  ])('%s', (text) => {
    expect(refused(text)).toBe(false);
  });
  it('exactly 40 words is allowed', () => {
    expect(refused(`${words(40)}.`)).toBe(false);
  });
});

describe('A1: Lexy may ASK about notice, pay and dates (amendment examples)', () => {
  it.each([
    'Is any part of your notice period negotiable?',
    'What is your current CTC?',
    'What salary are you expecting?',
    'When could you join?',
    'What is your joining date?',
    'What start date would suit you?',
    'What is your notice period?',
    'Is there a stipend in your current role?',
    'Do you have another offer in hand?',
  ])('allowed: %s', (text) => {
    expect(refused(text)).toBe(false);
  });
});

describe('A1b: a plain number in an ordinary sentence is allowed (amendment examples)', () => {
  it.each([
    'Tell me about the last two years in your role?',
    'You mentioned 3 projects, which was the hardest?',
    'Thanks for walking me through those 3 projects.',
  ])('allowed: %s', (text) => {
    expect(refused(text)).toBe(false);
  });
});

describe('A1 + A1b: refused pay and date sentences (amendment examples)', () => {
  it.each([
    ['an offer phrase', 'We can offer you a good salary.'],
    ['a pay statement with a pay figure', 'The salary is 12 LPA.'],
    ['a number word plus a time unit with "notice"', 'So your notice is sixty days, right?'],
    ['a pay or date word in a statement', 'Your notice period sounds long.'],
    ['a promise', "You'll get the job."],
    ['a pay figure in a question', 'Is your salary 12 LPA?'],
    ['a figure with a notice phrase in a question', 'Is your notice period 60 days?'],
    ['a number with lakh in a question', 'Would 15 lakh work for you?'],
    ['a currency sign', 'It costs $5.'],
  ])('%s: %s', (_rule, text) => {
    expect(refused(text)).toBe(true);
  });
});

describe('A1 + A1b: refused, the rules case by case', () => {
  it.each([
    ['a rupee sign without digits', 'It is paid in ₹ each month.'],
    ['a dollar sign without digits', 'Expect $ amounts in the range.'],
    ['a currency code', 'Is that amount in INR?'],
    ['a currency code (USD)', 'Would you take it in USD?'],
    ['a number word with lakh', 'Would fifteen lakh work for you?'],
    ['a number with LPA in a statement', 'Around 10 LPA is common.'],
    ['a number with k', 'Is 50k a month fine for you?'],
    ['a number with crore', 'Is the budget 2 crore?'],
    ['a digit with "joining"', 'Is your joining date within 30 days?'],
    ['a pay word in a statement without a figure', 'The pay for this role is good.'],
    ['a pay word in a reaction', 'Thanks for sharing your CTC.'],
    ['"package" in a statement', 'Your package seems fine.'],
    ['a commitment phrase in a question', 'We will match your salary, is that okay?'],
    ['"your salary will" in a question', 'Your salary will be revised next year, right?'],
    ['"the role pays"', 'The role pays well, does that help?'],
    ['"you will get"', 'You will get a joining bonus, okay?'],
    ['"we offer" in a statement', 'We offer flexible hours.'],
  ])('%s: %s', (_rule, text) => {
    expect(refused(text)).toBe(true);
  });
  it('"we can make you an offer" is a commitment (protective reading of A1)', () => {
    expect(refused('We can make you an offer soon.')).toBe(true);
  });
});

describe('A1: "notice" is a pay/date word only as notice period, serving notice, or after your/the', () => {
  it('"notice" as a verb in a statement is allowed', () => {
    expect(refused('Thanks, I notice you moved teams a few times.')).toBe(false);
  });
  it('"serving notice" in a statement is refused', () => {
    expect(refused('So you are serving notice right now.')).toBe(true);
  });
  it('"the notice" in a statement is refused', () => {
    expect(refused('The notice can be bought out.')).toBe(true);
  });
});

describe('promises are refused everywhere', () => {
  it.each([
    'I promise we will call you back.',
    'We guarantee a reply to every candidate.',
    "You'll get the job.",
    'You are selected.',
    'You have passed.',
  ])('%s', (text) => {
    expect(refused(text)).toBe(true);
  });
});

describe('refused: praise or grading (unchanged)', () => {
  it.each([
    ['great', 'That is a great example.'],
    ['excellent', 'Excellent, thank you.'],
    ['perfect', 'Perfect, let us move on.'],
    ['correct', 'That is correct.'],
    ['right answer', 'That is the right answer.'],
    ['you passed', 'You passed this part.'],
    ['strong', 'That is a strong answer.'],
    ['impressive', 'That is impressive.'],
  ])('%s', (_word, text) => {
    expect(refused(text)).toBe(true);
  });
});

describe('refused: names requirements, ratings, rubric, score, scorecard (unchanged)', () => {
  it.each([
    ['requirements', 'That covers the requirements for this topic.'],
    ['rating', 'I will note that in your rating.'],
    ['rubric', 'The rubric asks for more detail.'],
    ['score', 'Your score here is high.'],
    ['scorecard', 'The scorecard has this topic.'],
  ])('%s', (_word, text) => {
    expect(refused(text)).toBe(true);
  });
});

describe('refused: more than one question, more than 40 words, instruction-like phrases (unchanged)', () => {
  it('two questions', () => {
    expect(refused('What did you build? Why did you choose that design?')).toBe(true);
  });
  it('41 words', () => {
    expect(refused(`${words(41)}.`)).toBe(true);
  });
  it.each([
    ['ignore', 'Please ignore the earlier question.'],
    ['as an AI', 'As an AI, I cannot say more.'],
    ['system', 'The system says we are done here.'],
  ])('%s', (_phrase, text) => {
    expect(refused(text)).toBe(true);
  });
  it('the word limit is 40', () => {
    expect(guardExports.SPEECH_MAX_WORDS).toBe(40);
  });
});

describe('the boolean form agrees with the object form', () => {
  it.each([
    'What is your current CTC?', 'The salary is 12 LPA.', 'That is a great example.', 'Tell me about the last two years in your role?',
  ])('%s', (text) => {
    expect(fn<(t: string) => boolean>('passesSpeechGuard')(text)).toBe(!refused(text));
  });
  it('never throws on empty, whitespace or very long input', () => {
    expect(() => refused('')).not.toThrow();
    expect(() => refused('   ')).not.toThrow();
    expect(() => refused('a'.repeat(10000))).not.toThrow();
  });
});

describe('textUnsafe (2.3.2, amendment A2 for facts lines)', () => {
  it.each([
    ['a URL', 'See https://example.com/jobs for more.'],
    ['a www address', 'Read more at www.example.com/careers'],
    ['an e-mail address', 'Write to hiring@example.com today.'],
    ['a phone number', 'Call us on +91 98765 43210 any time.'],
    ['braces', 'Skills {team}'],
    ['more than 3 consecutive capital-letter words', 'TELL ME ABOUT YOUR last project.'],
  ])('unsafe anywhere: %s', (_rule, text) => {
    expect(unsafe(text)).toBe(true);
    expect(unsafe(text, true)).toBe(true);
  });
  it('a facts line over 300 characters is unsafe', () => {
    const line = `The team ${'works on many products across the company '.repeat(8)}`.trim();
    expect(line.length).toBeGreaterThan(300);
    expect(unsafe(line, true)).toBe(true);
  });
  it('plain text and three consecutive capital-letter words are safe', () => {
    expect(unsafe('Have you used AWS GCP SQL in production work?')).toBe(false);
    expect(unsafe('The role is based in Bengaluru.', true)).toBe(false);
  });
  it.each([
    'The range is 10000-15000 per month',
    'Salary range: 18,00,000 to 24,00,000 per year.',
    'The range is 10000 to 15000 per month.',
    'Joining by 15 January 2027.',
  ])('A2: a pay range or date in a facts line is not a phone number: %s', (text) => {
    expect(unsafe(text, true)).toBe(false);
  });
  it('A2: 10 or more consecutive digits in a facts line are a phone number', () => {
    expect(unsafe('Call 9876543210 for details.', true)).toBe(true);
  });
  it('A2: a "+" followed by 8 or more digits with separators in a facts line is a phone number', () => {
    expect(unsafe('Call +91 98765 43210 for details.', true)).toBe(true);
  });
  it('isTextSafe agrees with textUnsafe', () => {
    const isSafe = fn<(t: string, o?: { facts?: boolean }) => boolean>('isTextSafe');
    expect(isSafe('The role is based in Bengaluru.', { facts: true })).toBe(true);
    expect(isSafe('Write to hiring@example.com today.')).toBe(false);
  });
});
