/**
 * Ask Hiku's redaction (R35, R51): what it masks (a superset of the audit patterns plus the review's
 * three gaps), what it keeps (ids, free-text digests), the caps, and that it is linear: worst-case
 * strings finish in milliseconds where the audit's e-mail pattern took seconds.
 */

import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { maskText, redactForHiku, REDACT_MAX_CHARS, REDACTED } from '../redact.js';

const AT = String.fromCharCode(64);
const FW_AT = '＠';
// Credential-shaped values are built at run time from parts (R44).
const JWT = ['eyJ' + 'h'.repeat(12), 'p'.repeat(14), 's'.repeat(14)].join('.');
const SK = ['sk', 'A1'.repeat(12)].join('-');
const AKIA = 'AKIA' + 'Q7'.repeat(8);
const LONG_WORD = 'Zx9'.repeat(11);

describe('maskText', () => {
  it('masks e-mails (fullwidth after NFKC, any case), phone runs, credentials and text blocks', () => {
    const cases: Array<[string, RegExp]> = [
      [`write to Jane.Doe${AT}Example.COM please`, /jane|example/i],
      [`mail priya.sharma${AT}example.com`, /priya|example/],
      ['call +1 555 010 0000 or 555-010-0001 or 555.010.0002', /555/],
      ['id 9876543210', /9876543210/],
      [`token ${JWT} end`, /hhhh|pppp/],
      [`key=${SK}`, /A1A1/],
      [`aws ${AKIA}`, /Q7Q7/],
      [`entropy ${LONG_WORD} x`, /Zx9Zx9/],
      ['header Bearer abc.def-123 trailing', /abc\.def/],
      ['the transcript says hello there\nnext line', /hello there/],
    ];
    for (const [input, leak] of cases) expect(maskText(input), input).not.toMatch(leak);
    expect(maskText(`mail priya.sharma${AT}example.com`)).toBe(`mail ${REDACTED}`);
    expect(maskText('the transcript says hello there\nnext line')).toBe(`the ${REDACTED}\nnext line`);
  });

  it('keeps ordinary text, hex UUIDs (all-digit ones read as phone runs, as before), short numbers and words with underscores', () => {
    const keep = 'Role a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d has 7 questions; q_1 and notice_period_in_days_for_the_candidate_role stay.';
    expect(maskText(keep)).toBe(keep);
    expect(maskText('call me at 12345')).toBe('call me at 12345');
  });

  it('masks a fullwidth or small at sign without normalising, and phone numbers with an area code in parentheses', () => {
    const at = String.fromCharCode(0xff20);
    const small = String.fromCharCode(0xfe6b);
    expect(maskText(['jane', at, 'example.com'].join(''))).toBe(REDACTED);
    expect(maskText(['write to jane.doe', small, 'example.co.in now'].join(''))).toBe(`write to ${REDACTED} now`);
    expect(maskText('(555) 010-0000')).toBe(REDACTED);
    expect(maskText('call +1 (555) 010-0000 today')).toBe(`call ${REDACTED} today`);
    expect(maskText('(022) 2345 6789')).toBe(REDACTED);
    // Not phone numbers: a date in parentheses next to a count, a short bracketed number, a year.
    expect(maskText('(2026-12-14) 10 metrics')).toBe('(2026-12-14) 10 metrics');
    expect(maskText('step (12) of 40, 7 saved')).toBe('step (12) of 40, 7 saved');
    expect(maskText('(2026) 3 pending')).toBe('(2026) 3 pending');
  });

  it('stays linear on parentheses and at-sign floods', () => {
    const at = String.fromCharCode(0xff20);
    for (const flood of ['(12)'.repeat(8192), '('.repeat(32768), ['a', at].join('').repeat(16384), '(1'.repeat(16384)]) {
      const started = performance.now();
      maskText(flood, false);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  it('cuts at the cap before anything runs', () => {
    const out = maskText('word '.repeat(2_000));
    expect(out.startsWith('word word')).toBe(true);
    expect(out).toContain('[cut 6000 chars]');
    expect(out.length).toBeLessThan(REDACT_MAX_CHARS + 40);
  });
});

describe('redactForHiku', () => {
  it('drops sensitive keys, masks strings and long integers, redacts a fullwidth at sign', () => {
    const out = redactForHiku({
      a: `x${FW_AT}y.test`, n: 15550100000, small: 42, transcript: 'dropped', password: 'hunter-two', nested: [{ b: 'call 98765 43210' }],
    }) as Record<string, unknown>;
    expect(out).not.toHaveProperty('transcript');
    expect(out).not.toHaveProperty('password');
    expect(out.n).toBe(REDACTED);
    expect(out.small).toBe(42);
    expect(JSON.stringify(out)).not.toMatch(/y\.test|98765/);
  });

  it('keeps a free-text digest under the sha256 key only', () => {
    const hex = 'ab'.repeat(32);
    const out = redactForHiku({ jd: { chars: 10, sha256: hex }, other: hex }) as Record<string, Record<string, unknown> | string>;
    expect((out.jd as Record<string, unknown>).sha256).toBe(hex);
    expect(out.other).toBe(REDACTED);
  });

  it('is linear: worst-case 32,768-character strings take milliseconds (R51)', () => {
    const n = 32_768;
    const inputs = {
      spaceFree: 'x'.repeat(n),
      dotted: 'a.'.repeat(n / 2),
      ats: 'a' + AT.repeat(n - 1),
      atDots: `a${AT}a.`.repeat(n / 4),
      digits: '1 '.repeat(n / 2),
      jwtish: 'eyJ'.repeat(Math.floor(n / 3)),
      dashes: 'xoxb-'.repeat(Math.floor(n / 5)),
      keyRun: 'sk-'.repeat(Math.floor(n / 3)),
    };
    const timings: Record<string, number> = {};
    for (const [name, value] of Object.entries(inputs)) {
      const started = performance.now();
      redactForHiku({ value, list: [value, value], [value.slice(0, 5_000)]: value });
      maskText(value);
      timings[name] = Math.round((performance.now() - started) * 10) / 10;
    }
    // eslint-disable-next-line no-console
    console.info(`[R51] redactForHiku + maskText on 32,768-char worst cases (ms): ${JSON.stringify(timings)}`);
    if (process.env.HIKU_TIMING_OUT) appendFileSync(process.env.HIKU_TIMING_OUT, `redact ${JSON.stringify(timings)}\n`);
    for (const [name, ms] of Object.entries(timings)) expect(ms, name).toBeLessThan(250);
  });
});
