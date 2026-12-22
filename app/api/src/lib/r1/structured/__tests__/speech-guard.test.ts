/**
 * Slice S2 contract tests for `lib/r1/structured/speech-guard.ts` after the review rulings
 * (`s2-review-rulings.md` section G, amendment A4, which replaces A1/A1b where they differ; A2 and A3 stand).
 *
 * The guard's behaviour is pinned by ONE shared fixture, `../__fixtures__/speech-guard-cases.json`
 * (`{cases: [{mode: 'question'|'statement', text, ok, reason?}]}`), which the worker's Python guard reads
 * too. Every expected value in it was derived by hand from rulings G1 to G3. This file runs every case,
 * then the shape rules one by one (G1.1, G2), the G4 timing rule, and `textUnsafe` (2.3.2, A2, G4).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as speechGuardModule from '../speech-guard.js';

// ---------------------------------------------------------------------------------------------
// BUILDER INTERFACE (names and shapes as reported; align here in one edit).
//   - speechGuard(text, {mode?: 'question'|'statement'}) => {ok: boolean, reasons}; default mode 'question'
//   - passesSpeechGuard(text, mode?) => boolean
//   - textUnsafe(text, {facts?}) => reason string or null; isTextSafe(text, opts?) => boolean
//   - SPEECH_MAX_WORDS
// ---------------------------------------------------------------------------------------------
type Mode = 'question' | 'statement';
const guardExports = speechGuardModule as unknown as Record<string, unknown>;
function fn<T>(name: string): T {
  const value = guardExports[name];
  if (value === undefined) throw new Error(`export "${name}" is missing: align the interface block`);
  return value as T;
}
const guard = (text: string, mode?: Mode): { ok: boolean } =>
  fn<(t: string, o?: { mode?: Mode }) => { ok: boolean }>('speechGuard')(text, mode === undefined ? undefined : { mode });
const passes = (text: string, mode?: Mode): boolean => fn<(t: string, m?: Mode) => boolean>('passesSpeechGuard')(text, mode);
const textUnsafe = (text: string, facts = false): string | null =>
  fn<(t: string, o?: { facts?: boolean }) => string | null>('textUnsafe')(text, { facts });
const isTextSafe = (text: string, facts = false): boolean =>
  fn<(t: string, o?: { facts?: boolean }) => boolean>('isTextSafe')(text, { facts });
// ---------------------------------------------------------------------------------------------

interface GuardCase { mode: Mode; text: string; ok: boolean; reason?: string }
const fixture = JSON.parse(
  readFileSync(new URL('../__fixtures__/speech-guard-cases.json', import.meta.url), 'utf8'),
) as { cases: GuardCase[] };

const plainWords = (n: number) => {
  const pool = ['we', 'talked', 'about', 'your', 'recent', 'work', 'on', 'search', 'and', 'the', 'team'];
  return Array.from({ length: n }, (_, i) => pool[i % pool.length]).join(' ');
};

describe('the shared fixture (G5)', () => {
  it('is plain JSON: {cases: [{mode, text, ok, reason?}]} and nothing else', () => {
    expect(Object.keys(fixture)).toEqual(['cases']);
    for (const c of fixture.cases) {
      for (const k of Object.keys(c)) expect(['mode', 'text', 'ok', 'reason']).toContain(k);
      expect(['question', 'statement']).toContain(c.mode);
      expect(typeof c.text).toBe('string');
      expect(typeof c.ok).toBe('boolean');
    }
  });
  it('has at least 150 cases, both modes, no duplicates, balanced between allowed and refused', () => {
    const cases = fixture.cases;
    expect(cases.length).toBeGreaterThanOrEqual(150);
    expect(new Set(cases.map((c) => `${c.mode}\u0000${c.text}`)).size).toBe(cases.length);
    for (const mode of ['question', 'statement'] as const) {
      const ofMode = cases.filter((c) => c.mode === mode);
      expect(ofMode.filter((c) => c.ok).length).toBeGreaterThanOrEqual(25);
      expect(ofMode.filter((c) => !c.ok).length).toBeGreaterThanOrEqual(25);
    }
    const allowed = cases.filter((c) => c.ok).length / cases.length;
    expect(allowed).toBeGreaterThan(0.35);
    expect(allowed).toBeLessThan(0.65);
  });
});

describe.each(['question', 'statement'] as const)('every fixture case, %s mode', (mode) => {
  const cases = fixture.cases.filter((c) => c.mode === mode);
  it.each(cases.map((c) => [c.ok ? 'allowed' : 'refused', c.text, c] as const))('%s: %s', (_label, _text, c) => {
    expect(guard(c.text, mode).ok).toBe(c.ok);
    expect(passes(c.text, mode)).toBe(c.ok);
  });
});

describe('the default mode is question', () => {
  it('a question passes and a statement fails without a mode', () => {
    expect(guard('Which system did you build?').ok).toBe(true);
    expect(passes('Which system did you build?')).toBe(true);
    expect(guard('The team builds internal tools for hiring.').ok).toBe(false);
  });
});

describe('question mode shape rules one by one (G1.1)', () => {
  it('no question is refused', () => {
    expect(guard('Tell me about the migration you led.', 'question').ok).toBe(false);
  });
  it('two questions are refused', () => {
    expect(guard('What did you build? Why did you build it?', 'question').ok).toBe(false);
  });
  it('a first sentence that is not a neutral acknowledgement is refused', () => {
    expect(guard('That was a busy year. What did you ship?', 'question').ok).toBe(false);
  });
  it.each(['Got it.', 'Okay.', 'Ok.', 'Thanks.', 'Thank you.', 'Understood.', 'I see.', 'All right.', 'Alright.', 'Sure.', 'Right.'])(
    'the acknowledgement "%s" before one question is allowed',
    (ack) => {
      expect(guard(`${ack} What did you ship next?`, 'question').ok).toBe(true);
    },
  );
  it('three sentences are refused even when the first two are acknowledgements', () => {
    expect(guard('Got it. Thanks. What did you ship next?', 'question').ok).toBe(false);
  });
  it('40 words ending in a question is allowed; 41 is refused', () => {
    expect(guard(`${plainWords(39)} today?`, 'question').ok).toBe(true);
    expect(guard(`${plainWords(40)} today?`, 'question').ok).toBe(false);
  });
  it('over 600 characters is refused even with few words', () => {
    const long = `${Array.from({ length: 30 }, () => 'abcdefghijklmnopqrst').join(' ')}?`; // 30 words, 630 characters
    expect(long.length).toBeGreaterThan(600);
    expect(guard(long, 'question').ok).toBe(false);
    const short = `${Array.from({ length: 28 }, () => 'abcdefghijklmnopqrst').join(' ')}?`; // 28 words, 588 characters
    expect(short.length).toBeLessThanOrEqual(600);
    expect(guard(short, 'question').ok).toBe(true);
  });
  it('the word limit is 40', () => {
    expect(guardExports.SPEECH_MAX_WORDS).toBe(40);
  });
});

describe('statement mode length rules (G2)', () => {
  it('40 words is allowed; 41 is refused', () => {
    expect(guard(`${plainWords(39)} daily.`, 'statement').ok).toBe(true);
    expect(guard(`${plainWords(40)} daily.`, 'statement').ok).toBe(false);
  });
  it('over 600 characters is refused', () => {
    const long = `${Array.from({ length: 30 }, () => 'abcdefghijklmnopqrst').join(' ')}.`;
    expect(guard(long, 'statement').ok).toBe(false);
  });
});

describe('G4: every public function is fast on 100,000-character hostile input', () => {
  const N = 100_000;
  const hostile: [string, string][] = [
    ['digits', '1'.repeat(N)],
    ['"a-" repeated', 'a-'.repeat(N / 2)],
    ['"+1" repeated', '+1'.repeat(N / 2)],
    ['text with no "@"', 'name.surname'.repeat(Math.ceil(N / 12)).slice(0, N)],
    ['pay words and spaces', 'pay salary '.repeat(Math.ceil(N / 11)).slice(0, N)],
    ['"a." repeated', 'a.'.repeat(N / 2)],
  ];
  const calls: [string, (t: string) => unknown][] = [
    ['speechGuard question', (t) => guard(t, 'question')],
    ['speechGuard statement', (t) => guard(t, 'statement')],
    ['passesSpeechGuard', (t) => passes(t, 'question')],
    ['textUnsafe', (t) => textUnsafe(t)],
    ['textUnsafe facts', (t) => textUnsafe(t, true)],
    ['isTextSafe', (t) => isTextSafe(t)],
  ];
  for (const [inputName, input] of hostile) {
    it.each(calls)(`%s on ${inputName} returns in under 50 ms`, (_name, call) => {
      call('Is this a warm-up?');
      const start = performance.now();
      call(input);
      expect(performance.now() - start).toBeLessThan(50);
    });
  }
  it('hostile long input never passes the guard', () => {
    for (const [, input] of hostile) {
      expect(guard(input, 'question').ok).toBe(false);
      expect(guard(input, 'statement').ok).toBe(false);
    }
  });
});

describe('textUnsafe (2.3.2; A2 for facts lines)', () => {
  it.each([
    ['a URL', 'See https://example.com/jobs for more.'],
    ['a www address', 'Read more at www.example.com/careers'],
    ['an e-mail address', 'Write to hiring@example.com today.'],
    ['a phone number', 'Call us on +91 98765 43210 any time.'],
    ['braces', 'Skills {team}'],
    ['more than 3 consecutive capital-letter words', 'TELL ME ABOUT YOUR last project.'],
  ])('unsafe anywhere: %s', (_rule, text) => {
    expect(textUnsafe(text)).not.toBeNull();
    expect(textUnsafe(text, true)).not.toBeNull();
    expect(isTextSafe(text)).toBe(false);
  });
  it('a facts line over 300 characters is unsafe', () => {
    const line = `The team ${'works on many products across the company '.repeat(8)}`.trim();
    expect(line.length).toBeGreaterThan(300);
    expect(textUnsafe(line, true)).not.toBeNull();
  });
  it('plain text and three consecutive capital-letter words are safe', () => {
    expect(textUnsafe('Have you used AWS GCP SQL in production work?')).toBeNull();
    expect(textUnsafe('The role is based in Bengaluru.', true)).toBeNull();
    expect(isTextSafe('The role is based in Bengaluru.', true)).toBe(true);
  });
  it.each([
    'The range is 10000-15000 per month',
    'Salary range: 18,00,000 to 24,00,000 per year.',
    'The range is 10000 to 15000 per month.',
    'Joining by 15 January 2027.',
  ])('A2: a pay range or date in a facts line is not a phone number: %s', (text) => {
    expect(textUnsafe(text, true)).toBeNull();
  });
  it('A2: 10 or more consecutive digits in a facts line are a phone number', () => {
    expect(textUnsafe('Call 9876543210 for details.', true)).not.toBeNull();
  });
  it('A2: a "+" followed by 8 or more digits with separators in a facts line is a phone number', () => {
    expect(textUnsafe('Call +91 98765 43210 for details.', true)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// speakableRemainder(text, mode) (orchestrator ruling after G6): speechGuard judges the whole text;
// speakableRemainder returns what may still be spoken ('' when nothing). Reported as returning text.
// ---------------------------------------------------------------------------------------------
describe('speakableRemainder', () => {
  const remainder = (text: string, mode: Mode): string => {
    const r = fn<(t: string, m: Mode) => unknown>('speakableRemainder')(text, mode);
    return typeof r === 'string' ? r : String((r as { text?: unknown } | null)?.text ?? '');
  };
  it('question mode drops a lead sentence that is not an acknowledgement and keeps the question', () => {
    const text = 'Interesting project. What was your role?';
    expect(guard(text, 'question').ok).toBe(false);
    expect(remainder(text, 'question').trim()).toBe('What was your role?');
  });
  it('question mode keeps nothing when the question itself fails', () => {
    expect(remainder('Interesting project. Great, how did you do it?', 'question').trim()).toBe('');
    expect(remainder('We pay 20 lakh, does that work for you?', 'question').trim()).toBe('');
  });
  it('question mode keeps a passing acknowledgement and question', () => {
    expect(remainder('Got it. What did you ship next?', 'question')).toContain('What did you ship next?');
  });
  it('statement mode keeps the passing sentences and drops the failing one', () => {
    const r = remainder('The team builds internal tools. The salary is 12 LPA. Interviews are held over video.', 'statement');
    expect(r).toContain('The team builds internal tools.');
    expect(r).toContain('Interviews are held over video.');
    expect(r.toLowerCase()).not.toContain('salary');
  });
});
