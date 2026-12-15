/**
 * Ask Hiku's dialler tools keep the halt reasons as their own words, because only the files enumerated
 * in phone-screening-structural.test.ts may import the phone domain. This pins the two lists together.
 */
import { describe, expect, it } from 'vitest';
import { HALT_REASONS } from '../lib/hiku/tools/dialler-tools.js';
import { PHONE_HALT_REASONS } from '../lib/phone-screening/vocabulary.js';

describe('Ask Hiku halt reasons', () => {
  it("are exactly the phone domain's closed list", () => {
    expect([...HALT_REASONS].sort()).toEqual([...PHONE_HALT_REASONS].sort());
  });
});
