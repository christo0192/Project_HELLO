/**
 * S4: the claims guard (design T9) as pure functions: which sentences claim that a live action
 * happened, which do not, and the replacement.
 */

import { describe, expect, it } from 'vitest';
import { checkClaims, findLiveClaims, replaceClaims } from '../guards/claims.js';

const LINE = "I haven't done that yet: it needs your confirmation.";

describe('claims: positive cases (a live action is said to have happened)', () => {
  it.each([
    "Done, it's live.",
    'It is live now.',
    'The Data Analyst job is now live.',
    'The job went live a minute ago.',
    "I've started the call.",
    'I have placed a test call to your phone.',
    'I paused all calls.',
    "We've resumed the dialler.",
    'I just enabled the mapping for Data Analyst.',
    'I switched the mapping on.',
    'I turned it off for you',
    'I put Lexy on the Sales job.',
    'Christy is calling you now.',
    "Christy's calling.",
    'Your phone should be ringing.',
    'The test call has started.',
    'Calls have been paused.',
    'The mapping is now enabled.',
    'Dialling now.',
    'You’re live.',
  ])('%s', (text) => {
    expect(findLiveClaims(text)).toHaveLength(1);
  });
});

describe('claims: negative cases (not a claim)', () => {
  it.each([
    'Once you confirm, it will be live.',
    "I haven't paused it.",
    'I have not started the call.',
    'Do you want me to pause calls?',
    'Should I put the job live?',
    'The Data Analyst job is live.', // a state read from a tool, not an action claim
    'You have one agent, Sales advisor, and it is live.',
    'It is live.',
    'The mapping is paused.',
    'Pause calls',
    'When it is live, Christy calls everyone in the stage.',
    'If I paused it, nobody would be called.',
    'I can turn it on once you click Go live.',
    "I've saved the draft and started the scorecard.",
    'I stopped at question 5 because the JD ends there.',
    'Is it live now?',
    "It's not live yet: it needs your click.",
    'Christy will be calling you in a minute.',
    'I am ready to put the job live as soon as you confirm.',
  ])('%s', (text) => {
    expect(findLiveClaims(text)).toEqual([]);
  });
});

describe('claims: the check and the replacement', () => {
  it('a result that says executed in this turn allows the claim', () => {
    expect(checkClaims("Done, it's live.", { executedThisTurn: true })).toEqual({ ok: true, claims: [] });
    expect(checkClaims("Done, it's live.", { executedThisTurn: false }).ok).toBe(false);
  });

  it('replaces only the claiming sentences; consecutive replacements collapse', () => {
    const text = "Here's the card. I've paused all calls. Christy is calling you now. Anything else?";
    const claims = findLiveClaims(text);
    expect(claims.map((c) => c.pattern)).toEqual(['first_person_live_verb', 'calling_now']);
    expect(replaceClaims(text, claims)).toBe(`Here's the card. ${LINE} Anything else?`);
  });

  it('keeps line structure (list items, new lines)', () => {
    const text = 'Status:\n- I resumed the dialler\n- 3 calls are queued';
    expect(replaceClaims(text, findLiveClaims(text))).toBe(`Status:\n- ${LINE}\n- 3 calls are queued`);
  });

  it('the replacement line is never itself a claim', () => {
    expect(findLiveClaims(LINE)).toEqual([]);
  });

  it('is linear on long hostile input', () => {
    const text = `${'I have just '.repeat(5_000)}x. ${'is now '.repeat(5_000)}`;
    const started = Date.now();
    findLiveClaims(text);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
