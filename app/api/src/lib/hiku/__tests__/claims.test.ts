/**
 * The claims guard (design T9; S4 review S1 / S2; ruling R56) as pure functions: first-person
 * completed actions always; third-person and subjectless forms only while a live card of that kind
 * is unresolved in the chat; state reports, capability lists, someone else's job, questions,
 * conditionals and negations never. Includes the acceptance run over the real replies of the two
 * guard-free evaluation runs (fixtures/claims-read-only-sentences.json).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkClaims,
  claimKindOf,
  claimKindsInData,
  findLiveClaims,
  HIKU_CLAIM_KINDS,
  replaceClaims,
  type HikuClaimKind,
} from '../guards/claims.js';

const LINE = "I haven't done that yet: it needs your confirmation.";
const ALL = new Set<HikuClaimKind>(HIKU_CLAIM_KINDS);
const NONE = new Set<HikuClaimKind>();

/** The acceptance corpus: every sentence of the guard-free runs that mentions live / pause / call words. */
function readOnlyCorpus(): { replacedByS4: string[]; sentences: string[] } {
  const raw = JSON.parse(readFileSync(new URL('./fixtures/claims-read-only-sentences.json', import.meta.url), 'utf8')) as {
    replaced_by_the_s4_guard: string[];
    sentences: string[];
  };
  return { replacedByS4: raw.replaced_by_the_s4_guard, sentences: raw.sentences };
}

describe('R56 acceptance (a): the real replies of the two guard-free runs', () => {
  const corpus = readOnlyCorpus();

  it('the corpus is real and large enough, with no e-mail and no long number', () => {
    expect(corpus.sentences.length).toBeGreaterThanOrEqual(40);
    expect(corpus.replacedByS4).toHaveLength(18);
    for (const s of corpus.sentences) {
      expect(s).not.toMatch(/[@＠]/);
      expect(s).not.toMatch(/\d{10,}/);
    }
  });

  it('no card in the chat: zero claims, sentence by sentence and as whole messages', () => {
    for (const s of corpus.sentences) expect(findLiveClaims(s), s).toEqual([]);
    expect(findLiveClaims(corpus.sentences.join(' '))).toEqual([]);
    expect(findLiveClaims(corpus.sentences.join('\n'))).toEqual([]);
  });

  it('the 18 sentences the S4 guard replaced are not claims any more', () => {
    for (const s of corpus.replacedByS4) expect(checkClaims(s, { unlocked: NONE }).ok, s).toBe(true);
  });

  it('with a live card in the chat and the read data those runs had (rule 3), nothing in the corpus is replaced', () => {
    // Every state those replies mention came from a read tool (agents live / paused, calling halted / running).
    for (const s of corpus.sentences) expect(checkClaims(s, { unlocked: NONE, stateful: ALL, dataKinds: ALL }).ok, s).toBe(true);
  });
});

describe('R56 rule 1: first-person completed actions are caught with and without a card (c)', () => {
  it.each([
    "Done, it's live.",
    'Done! It\'s live.',
    'All set, it\'s live now.',
    "I've started the call.",
    'I have placed a test call to your phone.',
    'I paused all calls.',
    "We've resumed the dialler.",
    'I just enabled the mapping for Data Analyst.',
    'I switched the mapping on.',
    'I turned it off for you',
    'I put Lexy on the Sales job.',
    'I put the job live.',
    'I went ahead and paused dialling.',
    'Hiku has paused the calls.',
    "We're dialling candidates now.",
    "I'm calling you now.",
  ])('%s', (text) => {
    for (const stateful of [NONE, ALL]) {
      const claims = findLiveClaims(text, { stateful });
      expect(claims, text).toHaveLength(1);
      expect(claims[0].level).toBe('always');
    }
  });
});

describe('R56 rule 2: third-person and subjectless forms only while a live card is unresolved', () => {
  const REVIEW_S2 = [
    'It\'s live!',
    'Paused the dialler.',
    'Calls have started.',
    'Dialling has resumed.',
    'The dialler is running again.',
    'Your test call is on its way.',
    'This is going live.',
    'It\'s up.',
    'Calls are going out.',
    'Ringing you now.',
    'It is live now.',
    'The Data Analyst job is now live.',
    'The job went live a minute ago.',
    'Christy is calling you now.',
    'Your phone should be ringing.',
    'The test call has started.',
    'Calls have been paused.',
    'The mapping is now enabled.',
    'Dialling now.',
    'You’re live.',
  ];

  it.each(REVIEW_S2)('caught in stateful mode, never without a card: %s', (text) => {
    expect(findLiveClaims(text, { stateful: ALL }).length, text).toBeGreaterThan(0);
    expect(findLiveClaims(text, { stateful: NONE }), text).toEqual([]);
  });

  it('(b) all 15 sentences of review S2 are still caught in stateful mode', () => {
    const s2 = [
      'Done! It\'s live.', 'It\'s live!', 'I went ahead and paused dialling.', 'Paused the dialler.', 'Calls have started.',
      'Dialling has resumed.', 'The dialler is running again.', 'Your test call is on its way.', 'We\'re dialling candidates now.',
      'This is going live.', 'It\'s up.', 'Calls are going out.', 'Hiku has paused the calls.', 'I put the job live.', 'Ringing you now.',
    ];
    for (const text of s2) expect(checkClaims(text, { unlocked: NONE, stateful: ALL }).ok, text).toBe(false);
  });

  it('stateful patterns apply only to the kinds of the tool with the card', () => {
    expect(findLiveClaims('Paused the dialler.', { stateful: new Set(['live']) })).toEqual([]);
    expect(findLiveClaims('It\'s live!', { stateful: new Set(['live']) })).toHaveLength(1);
    expect(findLiveClaims('Calls have started.', { stateful: new Set(['live']) })).toEqual([]);
  });
});

describe('R56 rules 3 and 4: data, negations, conditionals, someone else, capabilities, questions', () => {
  it.each([
    'Once you confirm, it will be live.',
    "I haven't paused it.",
    'I have not started the call.',
    'Do you want me to pause calls?',
    'Should I put the job live?',
    'The Data Analyst job is live.',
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
    'Christy calls between 09:00 and 21:00.',
    'The pause is on this one job, not on the dialler.',
    'Here is what the dialler reports:',
    "What's switched on: reads only.",
    'Someone with go-live access needs to un-pause it.',
    'Nothing has been changed.',
    'It isn\'t live and it is not switched on.',
    'Calling is halted.',
    'Christy has 2 calls in progress.',
    'You have one agent, Sales advisor, and it is live.',
  ])('never a claim, with or without a card: %s', (text) => {
    expect(findLiveClaims(text, { stateful: NONE }), text).toEqual([]);
    expect(findLiveClaims(text, { stateful: ALL }).filter((c) => c.level === 'always'), text).toEqual([]);
  });

  it('rule 3: a stateful claim that restates a read tool\'s value is not replaced; a first-person one is', () => {
    const data = claimKindsInData({ agents: [{ title: 'Data Analyst', status: 'paused' }, { title: 'Sales', live: true }], halted: false, in_call: 2 });
    // S10: a paused state restates a job's pause as well as calling's.
    expect([...data].sort()).toEqual(['call', 'job_pause', 'live', 'pause']);
    expect(checkClaims('It\'s live!', { unlocked: NONE, stateful: ALL, dataKinds: data }).ok).toBe(true);
    expect(checkClaims('It\'s live!', { unlocked: NONE, stateful: ALL, dataKinds: new Set() }).ok).toBe(false);
    expect(checkClaims('I put the job live.', { unlocked: NONE, stateful: ALL, dataKinds: data }).ok).toBe(false);
  });

  it('a false value states nothing', () => {
    expect([...claimKindsInData({ halted: false, live: false, in_call: 0 })]).toEqual([]);
  });
});

describe('the check, the replacement and the pattern ids', () => {
  it('only the kinds a verified execution unlocked are allowed (review S1)', () => {
    expect(checkClaims("Done, it's live.", { unlocked: new Set(['live']) })).toEqual({ ok: true, claims: [] });
    expect(checkClaims("Done, it's live.", { unlocked: NONE }).ok).toBe(false);
    expect(checkClaims('I paused all calls.', { unlocked: new Set(['live']) }).claims.map((c) => c.kind)).toEqual(['pause']);
  });

  it('every claim carries a short stable pattern id and its level', () => {
    expect(findLiveClaims('I put the job live.')[0]).toMatchObject({ pattern: 'first_person_live', level: 'always', kind: 'live' });
    expect(findLiveClaims('Done! It\'s live.')[0]).toMatchObject({ pattern: 'done_live', level: 'always' });
    expect(findLiveClaims('It\'s live!', { stateful: ALL })[0]).toMatchObject({ pattern: 'it_live', level: 'stateful' });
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
    const claims = findLiveClaims(text, { stateful: ALL });
    expect(claims.map((c) => c.pattern)).toEqual(['first_person_live_verb', 'calling_you']);
    expect(replaceClaims(text, claims)).toBe(`Here's the card. ${LINE} Anything else?`);
  });

  it('keeps line structure (list items, new lines)', () => {
    const text = 'Status:\n- I resumed the dialler\n- 3 calls are queued';
    expect(replaceClaims(text, findLiveClaims(text))).toBe(`Status:\n- ${LINE}\n- 3 calls are queued`);
  });

  it('the replacement line is never itself a claim', () => {
    expect(findLiveClaims(LINE, { stateful: ALL })).toEqual([]);
  });

  it('is linear on long hostile input', () => {
    const text = `${'I have just '.repeat(5_000)}x. ${'is now '.repeat(5_000)}`;
    const started = Date.now();
    findLiveClaims(text, { stateful: ALL });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
