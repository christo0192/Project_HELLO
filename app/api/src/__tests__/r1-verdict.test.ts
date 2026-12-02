/**
 * The owner's rule (2026-11-26, "Show and act on it"): lib/r1/verdict.ts reads the verdict a result
 * stands on from five closed fields, and words the failed trust-gate checks exactly as the R1 review
 * page does (web/src/lib/r1-review.ts CHECK_WORDS).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  R1_GATE_FAILURE_OTHER, R1_GATE_FAILURE_WORDS, R1_SHOWN_VERDICT_COLUMNS, R1_TOO_SHORT_TO_SCORE,
  decideR1Verdict, r1GateFailureWords, r1ShownVerdict, r1ShownVerdictOfRow, r1ShownVerdictOfSelect, r1VerdictOf,
} from '../lib/r1/verdict.js';
import { R1_GATE_LIMITS, r1BelowScoringFloor } from '../lib/r1/gate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const GATE_FAILED = { recommendation: null, r1Outcome: 'scored', r1ScoredRecommendation: 'reject', r1Valid: false,
  r1GateFailures: ['latency_p95_exceeded'] };

describe('r1VerdictOf', () => {
  it.each(['advance', 'hold', 'reject'] as const)('the column\'s %s stands; with no failed check, no human review', (verdict) => {
    expect(r1VerdictOf({ recommendation: verdict })).toEqual({ verdict, needsHumanReview: false });
    expect(r1VerdictOf({ recommendation: verdict, r1Outcome: 'scored', r1Valid: true, r1GateFailures: [] }))
      .toEqual({ verdict, needsHumanReview: false });
  });
  it.each(['advance', 'hold', 'reject'] as const)('the column\'s %s decided over failed checks carries them as reasons', (verdict) => {
    // R1_VERDICT_ALWAYS_ACTS: the column holds the verdict even when checks failed. The column wins over
    // raw.r1's own verdict, and the failed checks always come with it.
    const read = r1VerdictOf({ ...GATE_FAILED, recommendation: verdict });
    expect(read).toEqual({ verdict, needsHumanReview: true, gateFailures: ['latency_p95_exceeded'] });
    expect(Object.isFrozen(read)).toBe(true);
    expect(r1VerdictOf({ recommendation: verdict, r1GateFailures: ['runs_disagree', 'session_not_completed'] }))
      .toEqual({ verdict, needsHumanReview: true, gateFailures: ['runs_disagree', 'session_not_completed'] });
  });
  it.each([
    ['failures not a list', 'latency_p95_exceeded'],
    ['a free-text failure', ['Slow "hello"']],
    ['17 failures', Array.from({ length: 17 }, () => 'runs_disagree')],
  ])('a column verdict with %s keeps the verdict and reads no reasons (strict, closed codes only)', (_label, failures) => {
    expect(r1VerdictOf({ recommendation: 'hold', r1GateFailures: failures })).toEqual({ verdict: 'hold', needsHumanReview: false });
  });
  it('a NULL column with a failed gate stands on the scorer\'s own verdict, with the failures', () => {
    const read = r1VerdictOf(GATE_FAILED);
    expect(read).toEqual({ verdict: 'reject', needsHumanReview: true, gateFailures: ['latency_p95_exceeded'] });
    expect(Object.isFrozen(read)).toBe(true);
  });
  it.each([
    ['nothing', null],
    ['an empty object', {}],
    ['the human_review word in the column', { ...GATE_FAILED, recommendation: 'human_review' }],
    ['a placeholder outcome', { ...GATE_FAILED, r1Outcome: 'scoring_failed' }],
    ['no_candidate_speech', { ...GATE_FAILED, r1Outcome: 'no_candidate_speech' }],
    ['no overall score (the scorer\'s own word is human_review)', { ...GATE_FAILED, r1ScoredRecommendation: 'human_review' }],
    ['valid true with a NULL column', { ...GATE_FAILED, r1Valid: true }],
    ['valid as text', { ...GATE_FAILED, r1Valid: 'false' }],
    ['no failures', { ...GATE_FAILED, r1GateFailures: [] }],
    ['failures not a list', { ...GATE_FAILED, r1GateFailures: 'latency_p95_exceeded' }],
    ['a free-text failure', { ...GATE_FAILED, r1GateFailures: ['Slow "hello"'] }],
    ['17 failures', { ...GATE_FAILED, r1GateFailures: Array.from({ length: 17 }, () => 'runs_disagree') }],
    ['a role-play too short to score', { ...GATE_FAILED, r1GateFailures: ['roleplay_too_short', 'too_few_candidate_turns'] }],
    ['a too_little_roleplay placeholder (below the floor, never scored)', { ...GATE_FAILED, r1Outcome: 'too_little_roleplay',
      r1GateFailures: ['too_little_roleplay', 'too_few_candidate_turns'] }],
  ])('%s: no verdict', (_label, fields) => {
    expect(r1VerdictOf(fields as never)).toBeNull();
  });
  it('runs that disagreed or an invalid quote do not withhold the verdict: they are reasons (the production shape)', () => {
    // scorer.ts keeps the median verdict in raw.r1.scored_recommendation whatever the runs said.
    const failures = ['latency_p95_exceeded', 'runs_disagree', 'evidence_invalid'];
    expect(r1VerdictOf({ ...GATE_FAILED, r1ScoredRecommendation: 'hold', r1GateFailures: failures }))
      .toEqual({ verdict: 'hold', needsHumanReview: true, gateFailures: failures });
  });
  it('a short role-play by the clock alone (enough candidate turns) still has its verdict', () => {
    expect(r1VerdictOf({ ...GATE_FAILED, r1GateFailures: ['roleplay_too_short', 'session_not_completed'] })?.verdict).toBe('reject');
  });
  it('a family detail is a closed code too', () => {
    expect(r1VerdictOf({ ...GATE_FAILED, r1GateFailures: ['family_missing:f2'] })?.verdict).toBe('reject');
  });
});

describe('r1GateFailureWords', () => {
  it('reads like the R1 review page, word for word (web/src/lib/r1-review.ts CHECK_WORDS)', () => {
    const web = readFileSync(path.resolve(here, '../../../web/src/lib/r1-review.ts'), 'utf8').replace(/\r\n/g, '\n');
    const start = web.indexOf('const CHECK_WORDS: Readonly<Record<string, string>> = {');
    const end = web.indexOf('\n};', start);
    expect(start).toBeGreaterThan(0);
    const entries = [...web.slice(start, end).matchAll(/^\s+([a-z0-9_]+): '((?:[^'\\]|\\.)*)',$/gm)]
      .map((m) => [m[1]!, m[2]!.replace(/\\'/g, '\'')] as const);
    expect(entries.length).toBeGreaterThan(20);
    expect(Object.fromEntries(entries)).toEqual({ ...R1_GATE_FAILURE_WORDS });
    expect(web).toContain(`const OTHER_CHECK = '${R1_GATE_FAILURE_OTHER}';`);
  });
  it('drops the family detail and words an unknown code generically', () => {
    expect(r1GateFailureWords('family_missing:f2')).toBe('The learner did not raise every planned objection.');
    expect(r1GateFailureWords('brand_new_check')).toBe(R1_GATE_FAILURE_OTHER);
    expect(r1GateFailureWords('toString')).toBe(R1_GATE_FAILURE_OTHER);
  });
});

describe('decideR1Verdict (the scorer): owner 2026-11-26 and 2026-12-02', () => {
  const GATE_CODES = [
    'roleplay_duration_unknown', 'roleplay_too_short', 'family_missing:f2', 'push_missing:f3', 'family_slip:f4',
    'counter_missing', 'unprobed_reveal', 'out_of_level_commitment', 'out_of_level_concession', 'guard_hits',
    'fidelity_facts_missing', 'latency_unknown', 'latency_p95_exceeded', 'stt_sanity', 'system_failure_outcome',
    'session_not_completed', 'session_not_clean',
  ];
  it.each(GATE_CODES)('a gate failure alone (%s) leaves the scored verdict deciding, recorded as not valid', () => {
    for (const scored of ['advance', 'hold', 'reject'] as const) {
      expect(decideR1Verdict({ alwaysActs: true, gatePassed: false, trusted: scored, scored }))
        .toEqual({ recommendation: scored, valid: false, decides: true, policy: 'always_acts' });
    }
  });
  it.each(['runs_disagree', 'evidence_invalid', 'scoring_incomplete'])('an untrusted scoring (%s) still decides on the median verdict', () => {
    expect(decideR1Verdict({ alwaysActs: true, gatePassed: false, trusted: 'human_review', scored: 'hold' }))
      .toEqual({ recommendation: 'hold', valid: false, decides: true, policy: 'always_acts' });
  });
  it('a clean session decides as before', () => {
    expect(decideR1Verdict({ alwaysActs: true, gatePassed: true, trusted: 'advance', scored: 'advance' }))
      .toEqual({ recommendation: 'advance', valid: true, decides: true, policy: 'always_acts' });
  });
  it('no overall (the scorer\'s own word is human_review): nothing decides', () => {
    expect(decideR1Verdict({ alwaysActs: true, gatePassed: false, trusted: 'human_review', scored: 'human_review' }))
      .toEqual({ recommendation: 'human_review', valid: false, decides: false, policy: 'always_acts' });
  });
  it('the switch off is the old gate: any failure withholds the verdict', () => {
    expect(decideR1Verdict({ alwaysActs: false, gatePassed: false, trusted: 'advance', scored: 'advance' }))
      .toEqual({ recommendation: 'human_review', valid: false, decides: false, policy: 'gate' });
    expect(decideR1Verdict({ alwaysActs: false, gatePassed: true, trusted: 'human_review', scored: 'reject' }))
      .toEqual({ recommendation: 'human_review', valid: false, decides: false, policy: 'gate' });
    expect(decideR1Verdict({ alwaysActs: false, gatePassed: true, trusted: 'reject', scored: 'reject' }))
      .toEqual({ recommendation: 'reject', valid: true, decides: true, policy: 'gate' });
  });
});

describe('one definition of "too short to score"', () => {
  it('the floor is the gate\'s 8 qualifying turns, and the gate names it too_few_candidate_turns', () => {
    expect(R1_GATE_LIMITS.MIN_QUALIFYING_TURNS).toBe(8);
    expect(R1_TOO_SHORT_TO_SCORE).toBe('too_few_candidate_turns');
    expect([0, 3, 7].map(r1BelowScoringFloor)).toEqual([true, true, true]);
    expect([8, 9, 40].map(r1BelowScoringFloor)).toEqual([false, false, false]);
    expect(r1BelowScoringFloor(Number.NaN)).toBe(true);
  });
});

describe('r1ShownVerdict (the review page and the R1 lists): display only for older rows', () => {
  /** An older production shape: the column NULL because a check failed, the scorer's verdict in raw. */
  const OLD = {
    recommendation: null, overallScore: '40', r1Outcome: 'scored', r1ScoredRecommendation: 'reject', r1Valid: false,
    r1GateFailures: ['latency_p95_exceeded', 'runs_disagree', 'evidence_invalid'], r1RunsAgree: false, r1QualifyingTurns: 25,
  };
  it('an older gate-failed row shows its stored verdict and overall, with warnings, by display only', () => {
    expect(r1ShownVerdict(OLD, true)).toEqual({
      state: 'verdict', recommendation: 'reject', overall: 40, source: 'stored', has_warnings: true, qualifying_turns: 25, min_turns: 8,
    });
  });
  it('a column verdict shows as decided; with a failed check it has warnings, clean it has none', () => {
    expect(r1ShownVerdict({ ...OLD, recommendation: 'reject' }, true)).toMatchObject({ state: 'verdict', source: 'decided', has_warnings: true });
    expect(r1ShownVerdict({ recommendation: 'reject', overallScore: 0, r1Outcome: 'scored', r1ScoredRecommendation: 'reject',
      r1Valid: true, r1GateFailures: [], r1RunsAgree: true, r1QualifyingTurns: 28 }, true))
      .toMatchObject({ state: 'verdict', recommendation: 'reject', overall: 0, source: 'decided', has_warnings: false });
  });
  it('the floor applies at read time: an older one-minute role-play shows "not enough role-play", never its number', () => {
    const short = { ...OLD, overallScore: 42, r1QualifyingTurns: 3,
      r1GateFailures: ['roleplay_too_short', 'too_few_candidate_turns', 'latency_unknown', 'scoring_incomplete'] };
    expect(r1ShownVerdict(short, true)).toEqual({
      state: 'not_enough_roleplay', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: 3, min_turns: 8,
    });
    // With no stored count, the gate's own code says it.
    expect(r1ShownVerdict({ ...short, r1QualifyingTurns: undefined }, true)).toMatchObject({ state: 'not_enough_roleplay', qualifying_turns: null });
  });
  it('a new below-floor placeholder reads "not enough role-play" with its count', () => {
    expect(r1ShownVerdict({ recommendation: null, overallScore: null, r1Outcome: 'too_little_roleplay', r1Valid: false,
      r1GateFailures: ['too_little_roleplay', 'too_few_candidate_turns'], r1QualifyingTurns: 2 }, true))
      .toMatchObject({ state: 'not_enough_roleplay', qualifying_turns: 2, overall: null });
  });
  it.each([
    ['a scoring_failed placeholder', { recommendation: null, overallScore: null, r1Outcome: 'scoring_failed', r1Valid: false, r1GateFailures: ['scoring_failed'] }],
    ['a no_candidate_speech placeholder', { ...OLD, r1Outcome: 'no_candidate_speech', overallScore: null }],
    ['no overall', { ...OLD, overallScore: null }],
    ['no scored verdict', { ...OLD, r1ScoredRecommendation: 'human_review' }],
    ['nothing', null],
  ])('%s shows no score', (_label, fields) => {
    expect(r1ShownVerdict(fields as never, true)).toMatchObject({ state: 'not_scored', recommendation: null, overall: null });
  });
  it('the switch off is the old page: an older withheld verdict reads not scored; a column verdict still shows', () => {
    expect(r1ShownVerdict(OLD, false)).toMatchObject({ state: 'not_scored', recommendation: null });
    expect(r1ShownVerdict({ ...OLD, r1QualifyingTurns: 3, r1GateFailures: ['too_few_candidate_turns'] }, false)).toMatchObject({ state: 'not_scored' });
    expect(r1ShownVerdict({ ...OLD, recommendation: 'hold', overallScore: 50 }, false)).toMatchObject({ state: 'verdict', recommendation: 'hold' });
  });
  it('reads a stored row and a JSON-path select alike, never raw itself', () => {
    const raw = { recommendation: 'human_review', transcript: 'SENTINEL', r1: { outcome: 'scored', valid: false, scored_recommendation: 'reject',
      gate: { passed: false, failures: OLD.r1GateFailures }, agreement: { runs_agree: false },
      administration_quality: { counts: { qualifyingTurns: 25 } }, runs: [{ note: 'SENTINEL' }] } };
    const fromRow = r1ShownVerdictOfRow({ recommendation: null, overall_score: '40', raw }, true);
    expect(fromRow).toEqual(r1ShownVerdict(OLD, true));
    expect(JSON.stringify(fromRow)).not.toContain('SENTINEL');
    expect(r1ShownVerdictOfSelect({ recommendation: null, overall_score: 40, r1_outcome: 'scored', r1_scored_recommendation: 'reject',
      r1_valid: false, r1_gate_failures: OLD.r1GateFailures, r1_runs_agree: false, r1_qualifying_turns: 25 }, true)).toEqual(fromRow);
    const items = R1_SHOWN_VERDICT_COLUMNS.split(',');
    expect(items).not.toContain('raw');
    expect(items.filter((item) => /raw/.test(item)).every((item) => /^r1_[a-z_]+:raw->r1->/.test(item))).toBe(true);
    expect(R1_SHOWN_VERDICT_COLUMNS).not.toMatch(/evidence|transcript|rationale|metric|runs->|turns->/);
  });
});
