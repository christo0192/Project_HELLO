/**
 * With inbound calls switched off the call-back line behaves as it did before inbound calls existed:
 * the same bytes, the same one database call, the same log lines, and nothing else is asked.
 * The recorded answers were written by the version before (dedb454c3) with the same case list.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createPlivoCallbackRouter } from '../integrations/plivo-callback/router.js';
import { CALLBACK_CASES, runCase, type CaseResult } from './support/plivo-callback-cases.js';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/plivo-callback-answers.json', import.meta.url), 'utf8')) as
  Record<string, CaseResult>;

describe('switched off: every request is answered as before', () => {
  it('the recorded list and the case list are the same', () => {
    expect(Object.keys(recorded)).toEqual(CALLBACK_CASES.map((c) => c.name));
    expect(CALLBACK_CASES.length).toBeGreaterThan(80);
  });
  for (const c of CALLBACK_CASES) {
    it(c.name, async () => {
      expect(await runCase(c, createPlivoCallbackRouter)).toEqual(recorded[c.name]);
    });
  }
});
