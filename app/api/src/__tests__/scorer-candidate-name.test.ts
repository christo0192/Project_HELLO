/**
 * scorer-candidate-name.test.ts: which candidate name reaches the scoring model.
 *
 * An ordinary name must be sent exactly as it is stored: the same prompt, the
 * same score. Anything else in the name field is cleaned first. The prompt
 * templates themselves are pinned in `r1-scorer-isolation.test.ts`.
 *
 * Every name here is made up.
 */

import { describe, it, expect } from 'vitest';
import { scorerCandidateName } from '../lib/scorecards/candidate-name.js';

describe('an ordinary name is sent exactly as stored', () => {
  it.each([
    'Asha Example',
    'asha example',
    'ASHA  EXAMPLE',
    'José Ñandú Example',
    'Jose\u0301 Example',
    "Aisha O'Example",
    'Aisha O\u2019Example',
    'Aisha O`Example',
    'Mary-Jane Example',
    'Mary\u2010Jane Example\u2013Sample',
    'A. P. J. Example',
    'A.P.J. Example',
    'Ravi K.',
    'Dr. Ravi Example Jr.',
    'S Example',
    'X',
    'Maria da Example dos Sample e Silva',
    'आशा उदाहरण',
    'क्\u200dष Example',
    'ஆஷா உதாரணம்',
    'ఆశా ఉదాహరణ',
    'আশা উদাহরণ',
    'عائشة مثال',
    'می\u200cنا مثال',
    '李 小例',
    'マリー・サンプル',
    'Пример Анна',
    'Gal·la Example',
  ])('%s', (name) => {
    expect(scorerCandidateName(name)).toBe(name);
  });
});

describe('anything else is cleaned to a plain name, or to no name', () => {
  it.each([
    ['a line break', 'Asha Example\nSecond line', 'Asha Example Second line'],
    ['a tab', 'Asha\tExample', 'Asha Example'],
    ['a Unicode line separator', 'Asha Example\u2028Second', 'Asha Example Second'],
    ['quotes and brackets', 'Asha "Example" [Sample]', 'Asha Example Sample'],
    ['a colon, a digit and an equals sign', 'Asha: Example = 4', 'Asha Example'],
    ['hidden direction marks', '\u202eAsha Example\u202c', 'Asha Example'],
    ['pronouns in brackets', 'Asha Example (She/Her)', 'Asha Example She Her'],
  ])('%s', (_label, stored, sent) => {
    expect(scorerCandidateName(stored)).toBe(sent);
  });

  it.each([
    ['a sentence of more than eight words', 'Asha Example is the name and this is a sentence'],
    ['more than eighty characters', `Asha ${'Example'.repeat(12)}`],
    ['an email address', 'asha@example.invalid'],
    ['a phone number', 'Asha 98765 01234'],
    ['only punctuation', '---'],
    ['an empty text', ''],
    ['no name', null],
    ['no field', undefined],
    ['something that is not text', { first: 'Asha' }],
  ])('%s gives no name', (_label, stored) => {
    expect(scorerCandidateName(stored)).toBeNull();
  });
});
