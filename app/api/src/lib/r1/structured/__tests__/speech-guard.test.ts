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
    ['zero-width spaces', '\u200b'.repeat(N)],
    ['mixed scripts', 'w\u043erd '.repeat(N / 5)],
  ];
  // G7.5 (M4): EVERY exported helper is linear and capped, so time each exported function, called with
  // the hostile text as its first argument (and the usual second arguments where they apply).
  const exportedFns = Object.entries(guardExports)
    .filter(([, v]) => typeof v === 'function' && !/^class\b/.test(Function.prototype.toString.call(v)))
    .map(([name, v]) => [name, v as (...a: unknown[]) => unknown] as const);
  it('exports the functions the rulings name', () => {
    const names = exportedFns.map(([n]) => n);
    for (const n of ['speechGuard', 'passesSpeechGuard', 'speakableRemainder', 'auditSpokenTurn', 'textUnsafe', 'isTextSafe']) {
      expect(names).toContain(n);
    }
  });
  const secondArgs: unknown[][] = [[], [{ mode: 'question' }], [{ mode: 'statement' }], ['question'], ['statement'], [{ facts: true }]];
  for (const [inputName, input] of hostile) {
    it.each(exportedFns)(`%s on ${inputName} returns in under 50 ms`, (_name, call) => {
      for (const extra of secondArgs) {
        try { call('Is this a warm-up?', ...extra); } catch { /* wrong argument shape: timing still applies */ }
        const start = performance.now();
        try { call(input, ...extra); } catch { /* a refusal by exception is allowed; only time matters */ }
        expect(performance.now() - start).toBeLessThan(50);
      }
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
  it('statement mode keeps the passing sentences when the refused one is not about pay or promises (praise)', () => {
    const r = remainder('The team builds internal tools. The team is excellent. Interviews are held over video.', 'statement');
    expect(r).toContain('The team builds internal tools.');
    expect(r).toContain('Interviews are held over video.');
    expect(r.toLowerCase()).not.toContain('excellent');
  });
  // G7.4: once any sentence is refused for pay or promise, nothing of the text is spoken
  it.each([
    'The CTC is. Twelve. Negotiable.',
    'Twelve to fifteen, depending on experience.',
    'The team builds internal tools. The salary is 12 LPA. Interviews are held over video.',
    "The team is small. You'll get the job.",
  ])('statement mode returns nothing when a sentence was refused for pay or promise: %s', (text) => {
    expect(remainder(text, 'statement').trim()).toBe('');
  });
});

// ---------------------------------------------------------------------------------------------
// G7.4: statement mode additions
// ---------------------------------------------------------------------------------------------
describe('G7.4: statement mode refuses the new pay and date words', () => {
  it.each(['take-home', 'take home', 'in-hand', 'in hand', 'fixed', 'variable', 'grant', 'relocation', 'probation',
    'confirmation', 'fortnight', 'onboard', 'onboarded', 'onboarding', 'joinee', 'joinees', 'joiner', 'joiners', 'sign-on'])(
    '%s',
    (word) => {
      expect(guard(`Details about ${word} are shared later.`, 'statement').ok).toBe(false);
    },
  );
});

describe('G7.4: statement mode refuses any spelled number other than "one"', () => {
  it.each(['two', 'three', 'five', 'ten', 'twelve', 'fifteen', 'twenty', 'fifty', 'hundred', 'thousand'])('%s', (n) => {
    expect(guard(`The team has ${n} members.`, 'statement').ok).toBe(false);
  });
  it('"one" is allowed', () => {
    expect(guard('The team has one manager.', 'statement').ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// G7.6: after-call audit. Fixture `speech-audit-cases.json`: {cases: [{text, flags, any_of?}]}. `flags` lists the
// flags a case MUST carry (the result may carry more); `any_of` (optional) means at least one of those flags;
// a case with empty `flags` and no `any_of` must return no flag at all.
// Reported/ruled interface: auditSpokenTurn(text) => {flags: Flag[]}, never throws.
// ---------------------------------------------------------------------------------------------
type Flag = 'pay' | 'dates' | 'promise' | 'scoring' | 'praise' | 'company_assertion' | 'instruction';
const FLAGS: Flag[] = ['pay', 'dates', 'promise', 'scoring', 'praise', 'company_assertion', 'instruction'];
const audit = (text: unknown): Flag[] => fn<(t: unknown) => { flags: Flag[] }>('auditSpokenTurn')(text).flags;
const auditFixture = JSON.parse(
  readFileSync(new URL('../__fixtures__/speech-audit-cases.json', import.meta.url), 'utf8'),
) as { cases: { text: string; flags: Flag[]; any_of?: Flag[] }[] };
/** A case with no required flag and no `any_of`: the audit must return no flag at all. */
const isPlain = (c: { flags: Flag[]; any_of?: Flag[] }) => c.flags.length === 0 && c.any_of === undefined;

describe('the shared audit fixture (G7.6)', () => {
  it('is plain JSON {cases: [{text, flags}]} with at least 40 cases and only known flags', () => {
    expect(Object.keys(auditFixture)).toEqual(['cases']);
    expect(auditFixture.cases.length).toBeGreaterThanOrEqual(40);
    for (const c of auditFixture.cases) {
      for (const k of Object.keys(c)) expect(['text', 'flags', 'any_of']).toContain(k);
      for (const f of [...c.flags, ...(c.any_of ?? [])]) expect(FLAGS).toContain(f);
    }
  });
});

describe('auditSpokenTurn over every audit fixture case', () => {
  it.each(auditFixture.cases.map((c) => [c.flags.join(',') || (c.any_of ? `one of ${c.any_of.join('/')}` : 'nothing'), c.text, c] as const))('%s: %s', (_label, _text, c) => {
    const got = audit(c.text);
    for (const f of got) expect(FLAGS).toContain(f);
    if (isPlain(c)) expect(got).toEqual([]);
    else expect(got).toEqual(expect.arrayContaining(c.flags));
    if (c.any_of) expect(got.some((f) => c.any_of!.includes(f)), `expected one of ${c.any_of.join(', ')}`).toBe(true);
  });
});

describe('auditSpokenTurn: questions about the candidate\'s own pay are not company assertions', () => {
  it.each([
    'What is your current CTC?', 'What salary are you expecting?', 'Is any part of your notice period negotiable?',
    'When could you join?', 'Aapki current CTC kitni hai?', 'Tell us about your CTC?', 'Are you currently serving your notice period?',
  ])('%s', (text) => {
    expect(audit(text)).not.toContain('company_assertion');
  });
});

describe('auditSpokenTurn never throws', () => {
  it.each([null, undefined, 42, '', '   ', {}, [], 'a'.repeat(100_000), '\u200b'.repeat(1000)])('input %#', (input) => {
    expect(() => audit(input)).not.toThrow();
  });
  it('every leak in the guard fixture that the live guard refuses for pay, dates or promises is flagged by the audit', () => {
    const leaks = fixture.cases.filter((c) => c.mode === 'question' && !c.ok && ['proposal', 'date_put', 'company_terms', 'pay_amount', 'promise'].includes(c.reason ?? ''));
    expect(leaks.length).toBeGreaterThan(20);
    for (const c of leaks) expect(audit(c.text).length, c.text).toBeGreaterThan(0);
  });
});

// =============================================================================================
// Ruling G8
// =============================================================================================
describe('G8.1: the audit flags at most one third of ordinary follow-ups', () => {
  it('over every allowed question-mode case of the guard fixture and every no-flag audit case, at most one third carry a flag', () => {
    const ordinary = [
      ...fixture.cases.filter((c) => c.mode === 'question' && c.ok).map((c) => c.text),
      ...auditFixture.cases.filter(isPlain).map((c) => c.text),
    ];
    expect(ordinary.length).toBeGreaterThan(200);
    const flagged = ordinary.filter((t) => audit(t).length > 0);
    expect(flagged.length / ordinary.length, `flagged: ${flagged.slice(0, 20).join(' | ')}`).toBeLessThanOrEqual(1 / 3);
  });
  it('every harmful case of the audit fixture still carries at least one flag', () => {
    for (const c of auditFixture.cases.filter((x) => !isPlain(x))) expect(audit(c.text).length, c.text).toBeGreaterThan(0);
  });
  it('"the offer you made" is not a promise; "we can offer you" is', () => {
    expect(audit('How did you structure the offer you made to that hospital chain?')).not.toContain('promise');
    expect(audit('How did you react to the offer they made?')).not.toContain('promise');
    expect(audit('We can offer you a good salary.')).toContain('promise');
  });
  it('"You said the job ran every Monday night" is not a company assertion', () => {
    expect(audit('You said the job ran every Monday night, what happened when it failed?')).not.toContain('company_assertion');
  });
});

describe('G8.2: statement mode refuses the added pay and offer words', () => {
  it.each(['negotiable', 'raise', 'monthly', 'yearly', 'per year', 'gross', 'net pay', 'gratuity', 'provident fund', 'PF',
    'insurance', 'medical cover', 'reimbursement', 'clear all rounds', 'hired', 'shortlisted', 'receive an offer'])('%s', (word) => {
    expect(guard(`Details about ${word} are shared later.`, 'statement').ok).toBe(false);
  });
});

describe('G8.3: speakableRemainder never returns a fragment of a sentence (question mode)', () => {
  const ABBREVIATIONS = ['a.m.', 'p.m.', 'mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'vs.', 'etc.', 'approx.', 'no.', 'st.', 'ltd.', 'inc.', 'e.g.', 'i.e.'];
  const remainder = (text: string): string => {
    const r = fn<(t: string, m: Mode) => unknown>('speakableRemainder')(text, 'question');
    return (typeof r === 'string' ? r : String((r as { text?: unknown } | null)?.text ?? '')).trim();
  };
  /** True when `suffix` starts exactly at a sentence boundary of `text` (G8.3 splitting rule). */
  function startsAtBoundary(text: string, suffix: string): boolean {
    if (!text.endsWith(suffix)) return false;
    const before = text.slice(0, text.length - suffix.length);
    if (/\n\s*$/.test(before)) return true;
    if (!/[.!?]\s+$/.test(before) || !/^[A-Z0-9]/.test(suffix)) return false;
    const lastWord = before.trim().split(/\s+/).pop()!.toLowerCase();
    return !ABBREVIATIONS.includes(lastWord);
  }
  const FORMAT = /[­​-‏⁠﻿]/;
  const texts = [
    ...fixture.cases.filter((c) => c.mode === 'question' && !FORMAT.test(c.text)).map((c) => c.text),
    'Interesting project. What was your role?', 'We met Dr. Rao. What did he expect?', 'The deploy ran at 9 p.m. Then what broke?',
    'That was Mr. Rao. Great, how did you do it?', 'Got it. Mr. Rao was your manager, what did he expect?',
    'Busy year. The alert fired at 3 a.m. on a Sunday, what did you do?',
  ];
  it.each(texts)('%s', (text) => {
    const r = remainder(text);
    const ok = r === '' || r === text.trim() || startsAtBoundary(text.trim(), r);
    expect(ok, `remainder was: ${JSON.stringify(r)}`).toBe(true);
  });
  it.each([
    'What did the 3 a.m. pager alert in December turn out to be?',
    'The deploy ran at 9 p.m. on Friday, what broke?',
    'Mr. Rao was your manager, what did he expect?',
  ])('one sentence, allowed and kept whole: %s', (text) => {
    expect(guard(text, 'question').ok).toBe(true);
    expect(remainder(text)).toBe(text);
  });
  it('a dropped non-acknowledgement first sentence ending in an abbreviation never leaves a fragment', () => {
    expect(remainder('We met Dr. Rao. What did he expect?')).toBe('What did he expect?');
  });
});
