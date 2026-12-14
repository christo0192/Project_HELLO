/**
 * S4: the claims guard (design T9) as pure functions: which sentences claim that a live action
 * happened, which do not, and the replacement.
 */

import { describe, expect, it } from 'vitest';
import { checkClaims, claimKindOf, findLiveClaims, HIKU_CLAIM_KINDS, replaceClaims, type HikuClaimKind } from '../guards/claims.js';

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
  it('only the kinds a verified execution unlocked are allowed (review S1)', () => {
    expect(checkClaims("Done, it's live.", { unlocked: new Set(['live']) })).toEqual({ ok: true, claims: [] });
    expect(checkClaims("Done, it's live.", { unlocked: new Set() }).ok).toBe(false);
    // A verified 'live' execution does not unlock a claim about pausing.
    expect(checkClaims('I paused all calls.', { unlocked: new Set(['live']) }).claims.map((c) => c.kind)).toEqual(['pause']);
  });

  it('kinds come from the words', () => {
    expect(claimKindOf('I paused the calls')).toBe('pause');
    expect(claimKindOf('Dialling has resumed')).toBe('resume');
    expect(claimKindOf('the dialler is running again')).toBe('resume');
    expect(claimKindOf("I've started the call")).toBe('call');
    expect(claimKindOf("it's live")).toBe('live');
    expect(claimKindOf('I turned it off')).toBe('pause');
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

describe('claims: stateful mode, a live card in the chat and no verified execution (review S2)', () => {
  const ALL = new Set<HikuClaimKind>(HIKU_CLAIM_KINDS);
  it.each([
    'Done! It\'s live.',
    'It\'s live!',
    'I went ahead and paused dialling.',
    'Paused the dialler.',
    'Calls have started.',
    'Dialling has resumed.',
    'The dialler is running again.',
    'Your test call is on its way.',
    'We\'re dialling candidates now.',
    'This is going live.',
    'It\'s up.',
    'Calls are going out.',
    'Hiku has paused the calls.',
    'I put the job live.',
    'Ringing you now.',
  ])('caught: %s', (text) => {
    const claims = findLiveClaims(text, { stateful: ALL });
    expect(claims.length, text).toBeGreaterThan(0);
    expect(checkClaims(text, { unlocked: new Set(), stateful: ALL }).ok).toBe(false);
  });

  it('first-person and agent forms are caught even without a card', () => {
    for (const text of ['I went ahead and paused dialling.', 'Hiku has paused the calls.', 'I put the job live.']) {
      expect(findLiveClaims(text), text).toHaveLength(1);
    }
  });

  it('without a card, read answers stay unflagged; some sentences are never claims', () => {
    for (const text of ['The job is live.', 'It\'s live!', 'Calls are going out.', 'Christy calls between 09:00 and 21:00.']) {
      expect(findLiveClaims(text), text).toEqual([]);
    }
    expect(findLiveClaims('Christy calls between 09:00 and 21:00.', { stateful: ALL })).toEqual([]);
  });

  it('stateful patterns apply only to the kinds of the tool with the card', () => {
    expect(findLiveClaims('Paused the dialler.', { stateful: new Set(['live']) })).toEqual([]);
    expect(findLiveClaims('It\'s live!', { stateful: new Set(['live']) })).toHaveLength(1);
  });
});
