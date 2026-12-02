/**
 * The owner's rule (2026-11-26, "Show and act on it"): lib/r1/verdict.ts reads the verdict a result
 * stands on from five closed fields, and words the failed trust-gate checks exactly as the R1 review
 * page does (web/src/lib/r1-review.ts CHECK_WORDS).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { R1_GATE_FAILURE_OTHER, R1_GATE_FAILURE_WORDS, r1GateFailureWords, r1VerdictOf } from '../lib/r1/verdict.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const GATE_FAILED = { recommendation: null, r1Outcome: 'scored', r1ScoredRecommendation: 'reject', r1Valid: false,
  r1GateFailures: ['latency_p95_exceeded'] };

describe('r1VerdictOf', () => {
  it.each(['advance', 'hold', 'reject'] as const)('the column\'s %s stands, no human review', (verdict) => {
    expect(r1VerdictOf({ recommendation: verdict })).toEqual({ verdict, needsHumanReview: false });
    // The column wins even when raw.r1 says something else.
    expect(r1VerdictOf({ ...GATE_FAILED, recommendation: verdict })).toEqual({ verdict, needsHumanReview: false });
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
