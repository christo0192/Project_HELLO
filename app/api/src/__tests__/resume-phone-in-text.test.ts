/**
 * resume-phone-in-text.test.ts: a number read from a resume may be called only
 * when its digits are in that resume's text.
 *
 * Two things can go wrong, and the second is the expensive one:
 *   1. a number the resume does not contain is kept, and a stranger is called;
 *   2. a number the resume DOES contain is dropped because it is written in an
 *      unusual way, and a real candidate is never screened.
 * Most of this file is therefore the list of ways a real number can be written.
 *
 * Every number here is made up.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveCandidatePhone,
  phoneDigitsInText,
  MODEL_STRUCTURER_VERSION,
} from '../lib/candidate-phone.js';
import {
  mergeStructuredResume,
  structureResumeWithModel,
  structureResumeWithModelDetailed,
} from '../lib/resume-structurer.js';
import { fallbackParseResumeText } from '../lib/resume-fallback.js';

const E164 = '+919876501234';

/** Render an ASCII number in another block of decimal digits. */
const inBlock = (zero: number, digits: string): string =>
  [...digits].map((d) => (/\d/.test(d) ? String.fromCodePoint(zero + Number(d)) : d)).join('');

describe('phoneDigitsInText keeps every number the resume really contains', () => {
  it.each([
    ['plain', 'Mobile: 9876501234'],
    ['with a space', 'Mobile: 98765 01234'],
    ['grouped 3-3-4', 'Mobile: 987 650 1234'],
    ['with dashes', 'Mobile: 98765-01234'],
    ['with an en dash and a non-breaking hyphen', 'Mobile: 987\u2013650\u20111234'],
    ['with dots', 'Mobile: 987.650.1234'],
    ['with brackets and a country code', 'Mobile: (+91) (98765) 01234'],
    ['with a country code glued on', 'Mobile: 919876501234'],
    ['with a double-zero country code', 'Mobile: 0091 98765 01234'],
    ['with a trunk zero', 'Mobile: 09876501234'],
    ['with a country code and a trunk zero', 'Mobile: +91 (0) 98765 01234'],
    ['split over a line break', 'Mobile: +91 98765\n01234\nPune'],
    ['split over a Windows line break', 'Mobile: +91 98765\r\n  01234'],
    ['split by words of a second column', 'Mobile: +91 98765\nSkills\n01234'],
    ['one digit at a time', 'Mobile: 9 8 7 6 5 0 1 2 3 4'],
    ['one digit per line', '9\n8\n7\n6\n5\n0\n1\n2\n3\n4'],
    ['next to a postal code', 'Pune 411001 9876501234'],
    ['glued to a postal code', 'Pune 4110019876501234'],
    ['glued to a page number', '19876501234'],
    ['followed by a second number', '9876501234/9000000001'],
    ['with no-break and thin spaces', 'Mobile: 98765\u00a001\u2009234'],
    ['with zero-width and direction marks', '\u202a98765\u200b012\ufeff34\u202c'],
    ['with a soft hyphen', '98765\u00ad01234'],
    ['with private-use icon glyphs', '\uf095 98765 \ue0b0 01234'],
    ['in full-width digits', `Mobile: ${inBlock(0xff10, '98765 01234')}`],
    ['in mathematical bold digits', `Mobile: ${inBlock(0x1d7ce, '9876501234')}`],
    ['in Devanagari digits', `Mobile: ${inBlock(0x0966, '98765 01234')}`],
    ['in Bengali digits', `Mobile: ${inBlock(0x09e6, '98765 01234')}`],
    ['in Tamil digits', `Mobile: ${inBlock(0x0be6, '98765 01234')}`],
    ['in Arabic-Indic digits', `Mobile: ${inBlock(0x0660, '98765 01234')}`],
    ['in Persian digits', `Mobile: ${inBlock(0x06f0, '98765 01234')}`],
    ['in keycap emoji', [...'9876501234'].map((d) => `${d}\ufe0f\u20e3`).join('')],
    ['in circled digits', '\u2468\u2467\u2466\u2465\u2464\u24ea\u2460\u2461\u2462\u2463'],
    ['with each digit doubled by overprinted bold', 'MMoobbiillee 99887766550011223344'],
    ['scanned with a letter O for a zero', 'Mobile: 98765 O1234'],
    ['scanned with l for 1 and Z for 2', 'Mobile: 98765 0lZ34'],
    ['scanned with S for 5', 'Mobile: 9876S 01234'],
    // A plus sign or 00 near the number that is not another country's code.
    ['with a space inside the country code sign', 'Mobile: + 91 98765 01234'],
    ['with the country code on the line before', 'Mobile: +91\n98765 01234'],
    ['with only the code in brackets', 'Mobile: +(91) 98765 01234'],
    ['with a spaced-out country code', 'Mobile: +9 1 98765 01234'],
    ['with a spaced double-zero country code', 'Mobile: 00 91 98765 01234'],
    ['with a zero in the country code', 'Mobile: +091 98765 01234'],
    ['with the country code twice', 'Mobile: +91-+91 98765 01234'],
    ['with a plus and no country code', 'Mobile: +9876501234'],
    ['after 10+2', 'Class 10+2 | 98765 01234'],
    ['after 10 + 2 on the line before', 'Class 10 + 2\n98765 01234'],
    ['after C++', 'Skills: C++, 98765 01234'],
    ['after C++ and a version', 'Skills: C++ 17\n98765 01234'],
    ['after a grade', 'Grade B+ 85, 98765 01234'],
    ['after years of experience', '10+ 98765 01234'],
    ['after office hours', '09:00 - 18:00, 98765 01234'],
    ['after a time and a room', '10:00 20 98765 01234'],
    ['after a date', '01/01/2000 98765 01234'],
    ['after a salary', 'Rs 5,00,000 98765 01234'],
    ['after a landline that ends in 00 22', '080 4000 00 22 / 98765 01234'],
    ['after another number with its code', '+91 90000 00001, 98765 01234'],
  ])('%s', (_label, text) => {
    expect(phoneDigitsInText(E164, text)).toBe(true);
  });
});

describe('phoneDigitsInText refuses a number the resume does not contain', () => {
  it.each([
    ['no digits at all', 'Asha Example\nSenior engineer'],
    ['an empty text', ''],
    ['a different number', 'Mobile: 90000 00001'],
    ['one digit different', 'Mobile: 98765 01235'],
    ['two digits swapped', 'Mobile: 98765 01243'],
    ['only the first nine digits', 'Mobile: 987650123'],
    ['only years, postal and employee codes', '2016-2021 Pune 411001 EMP 98765'],
    ['mostly letters that resemble digits', 'Mobile: 9B7 bSO lZ34'],
  ])('%s', (_label, text) => {
    expect(phoneDigitsInText(E164, text)).toBe(false);
  });

  it.each([
    ['+1', 'Mobile: +1 (987) 650-1234'],
    ['+1 glued on', '+19876501234'],
    ['+1 in brackets', '(+1) 987.650.1234'],
    ['+44 with a trunk zero', 'Mobile: +44 (0)9876 501234'],
    ['0044', 'Mobile: 0044 9876501234'],
    ['a three-digit code', '+971-98765-01234'],
    ['+1 on the line before', 'Mobile: +1\n9876501234'],
    ['+1 after another number', '90000 00001 / +1 987 650 1234'],
    ['full-width digits and sign', inBlock(0xff10, '\uff0b1 98765 01234')],
  ])('a number printed with the code of another country: %s', (_label, text) => {
    expect(phoneDigitsInText(E164, text)).toBe(false);
  });

  it('a number that itself starts with 91 is judged by the code in front of it', () => {
    for (const text of ['+91 91987 65012', '+919198765012', '9198765012', '0091 9198765012']) {
      expect(phoneDigitsInText('+919198765012', text), text).toBe(true);
    }
    expect(phoneDigitsInText('+919198765012', '+1 919 876 5012')).toBe(false);
  });

  it('answers quickly on a long text of separators and lookalike letters', () => {
    const started = Date.now();
    for (const filler of ['|', '9 ', 'O', '9O', '99', '9-------- ', '+1 ', '00 44 ', '+1--------1--------']) {
      expect(phoneDigitsInText('+919111111111', filler.repeat(25_000))).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('the model structurer drops a number the resume does not contain', () => {
  const answer = (phone: unknown) => async () => ({ name: 'Asha Example', email: 'asha@example.invalid', phone, skills: ['Sales'] });

  it('drops the number, keeps the candidate, and says so', async () => {
    const out = await structureResumeWithModelDetailed('Asha Example\nSales lead, Pune', answer('98765 01234'));
    expect(out.structured).toMatchObject({ name: 'Asha Example', email: 'asha@example.invalid', phone: null, skills: ['Sales'] });
    expect(out.failure).toBeNull();
    expect(out.phoneNotInText).toBe(true);
  });

  it('the wrapper that returns only the result applies the same check', async () => {
    const out = await structureResumeWithModel('Asha Example\nSales lead, Pune', answer(9876501234));
    expect(out?.name).toBe('Asha Example');
    expect(deriveCandidatePhone(out?.phone, MODEL_STRUCTURER_VERSION)).toEqual({ raw: null, e164: null, valid: false });
  });

  it('keeps a number the resume contains, unchanged and dialable', async () => {
    const out = await structureResumeWithModelDetailed('Asha Example\n+91 98765\n01234', answer('+91 98765 01234'));
    expect(out).not.toHaveProperty('phoneNotInText');
    expect(deriveCandidatePhone(out.structured?.phone, MODEL_STRUCTURER_VERSION))
      .toEqual({ raw: '+91 98765 01234', e164: E164, valid: true });
  });

  it('finds a number beyond the part of the text the model is shown', async () => {
    const out = await structureResumeWithModelDetailed(`${'word '.repeat(3_000)}\n98765 01234`, answer('98765 01234'));
    expect(out.structured?.phone).toBe('98765 01234');
  });

  it('leaves a number that could never be called as it was', async () => {
    // A foreign number or a landline is refused by the format gate already; it
    // stays in `phone_raw` for staff to read, exactly as before.
    const out = await structureResumeWithModelDetailed('Asha Example', answer('+14155552671'));
    expect(out.structured?.phone).toBe('+14155552671');
    expect(out).not.toHaveProperty('phoneNotInText');
  });

  it('then behaves like a resume in which the model found no number', async () => {
    // The text holds a different number, which only the regex finds. It fills
    // `phone_raw` and stays undialable, as it does whenever the model has none.
    const text = 'Asha Example\nMobile: 90000 00001';
    const out = await structureResumeWithModelDetailed(text, answer('98765 01234'));
    const merged = mergeStructuredResume(out.structured!, fallbackParseResumeText(text));
    expect(merged.phoneFromModel).toBe(false);
    expect(merged.structured.phone).toContain('90000');
  });
});
