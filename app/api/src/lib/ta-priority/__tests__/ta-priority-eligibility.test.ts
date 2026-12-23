/**
 * M058: which assessments get a review priority (eligibility.ts). One case per reason an assessment is not
 * applicable, and the edges that ARE applicable.
 */
import { describe, expect, it } from 'vitest';
import { evaluateTaPriority, MIN_SCORED_KEYS, type TaPriorityEligibilityInput } from '../eligibility.js';
import { TA_PRIORITY_METRIC_KEYS } from '../model.js';

const VERSION = '0b580000-0000-4000-8000-000000000001';

function metrics(values: unknown[], statuses: Array<string | null> = []): unknown[] {
  return TA_PRIORITY_METRIC_KEYS.map((key, i) => ({
    key,
    score: values[i],
    evidence_status: statuses[i] ?? (values[i] === null ? 'insufficient_evidence' : 'scored'),
  }));
}

function input(extra: Partial<TaPriorityEligibilityInput> = {}): TaPriorityEligibilityInput {
  return { source: 'phone', schema_version: 2, score_scale_max: 4, scorecard_version_id: VERSION, metrics: metrics([3, 4, 4, 3, 4, 3]), ...extra };
}

describe('evaluateTaPriority', () => {
  it('a complete phone v2 scorecard on the 1-4 scale is applicable, with its score', () => {
    const r = evaluateTaPriority(input());
    expect(r).toMatchObject({ applicable: true, usedKeys: [...TA_PRIORITY_METRIC_KEYS], notScored: [] });
    if (r.applicable) expect(r.score).toBeCloseTo(1.867, 6);
  });

  it.each([
    ['wrong source', { source: 'browser' }, 'not_phone'],
    ['schema v1', { schema_version: 1 }, 'not_v2'],
    ['scale 5', { score_scale_max: 5 }, 'scale'],
    ['no scorecard version', { scorecard_version_id: null }, 'no_scorecard_version'],
    ['empty scorecard version', { scorecard_version_id: '' }, 'no_scorecard_version'],
    ['metrics not an array', { metrics: null }, 'not_array'],
    ['metrics an object', { metrics: { communication: 3 } }, 'not_array'],
    ['five keys', { metrics: metrics([3, 4, 4, 3, 4, 3]).slice(0, 5) }, 'keys'],
    ['seven keys', { metrics: [...metrics([3, 4, 4, 3, 4, 3]), { key: 'extra_metric', score: 3, evidence_status: 'scored' }] }, 'keys'],
    ['a duplicated key', { metrics: [...metrics([3, 4, 4, 3, 4, 3]).slice(0, 5), { key: 'communication', score: 3, evidence_status: 'scored' }] }, 'keys'],
    ['an unknown key', { metrics: [...metrics([3, 4, 4, 3, 4, 3]).slice(0, 5), { key: 'typing_speed', score: 3, evidence_status: 'scored' }] }, 'keys'],
    ['an entry that is not an object', { metrics: [...metrics([3, 4, 4, 3, 4, 3]).slice(0, 5), 'communication'] }, 'keys'],
    ['a score of 0', { metrics: metrics([0, 4, 4, 3, 4, 3]) }, 'score_value'],
    ['a score of 5', { metrics: metrics([3, 5, 4, 3, 4, 3]) }, 'score_value'],
    ['a score of 2.5', { metrics: metrics([3, 4, 2.5, 3, 4, 3]) }, 'score_value'],
    ['a score "3"', { metrics: metrics([3, 4, 4, '3', 4, 3]) }, 'score_value'],
    ['a missing score', { metrics: metrics([3, 4, 4, undefined, 4, 3]) }, 'score_value'],
    ['a score with insufficient evidence', { metrics: metrics([3, 4, 4, 3, 4, 3], [null, null, 'insufficient_evidence']) }, 'score_value'],
    ['two scored keys', { metrics: metrics([null, null, 4, null, 2, null]) }, 'too_few_scored'],
    ['nothing scored', { metrics: metrics([null, null, null, null, null, null]) }, 'too_few_scored'],
  ] as Array<[string, Partial<TaPriorityEligibilityInput>, string]>)('%s is not applicable (%s)', (_label, extra, reason) => {
    expect(evaluateTaPriority(input(extra))).toEqual({ applicable: false, reason });
  });

  it(`exactly ${MIN_SCORED_KEYS} scored keys is applicable (the floor)`, () => {
    expect(MIN_SCORED_KEYS).toBe(3);
    const r = evaluateTaPriority(input({ metrics: metrics([3, null, 2, null, 3, null]) }));
    expect(r.applicable).toBe(true);
    if (r.applicable) {
      expect(r.score).toBeCloseTo(1.126, 6);
      expect(r.notScored).toEqual(['compensation_fit', 'shift_fitment', 'work_from_office_fitment']);
    }
  });

  it('keys in any order are read by key, not position', () => {
    const shuffled = [...(metrics([3, 4, 4, 3, 4, 3]) as unknown[])].reverse();
    const r = evaluateTaPriority(input({ metrics: shuffled }));
    expect(r.applicable).toBe(true);
    if (r.applicable) expect(r.score).toBeCloseTo(1.867, 6);
  });

  it('partial and incomplete_evidence scorecards are applicable (training applied no filter on either)', () => {
    const rowLike = { ...input(), partial: true, scoring_status: 'incomplete_evidence' };
    expect(evaluateTaPriority(rowLike).applicable).toBe(true);
  });
});
