/**
 * M058: the review priority formula (ta-priority-v1) against every real combination of the six criterion scores
 * (fixtures/ta-priority-v1-golden.json, 189 cases, no candidate data) and the fitted model file it was copied from.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scoreTaPriority, type TaPriorityMetrics } from '../formula.js';
import { TA_PRIORITY_MODEL_V1, TA_PRIORITY_METRIC_KEYS } from '../model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(path.join(here, 'fixtures/ta-priority-v1-golden.json'), 'utf8')) as {
  model_version: string;
  cases: Array<{ metrics: TaPriorityMetrics; expected_score: number }>;
};
const fitted = JSON.parse(readFileSync(path.join(here, 'fixtures/model-v1.json'), 'utf8')) as Record<string, any>;

const m = (values: Array<1 | 2 | 3 | 4 | null>): TaPriorityMetrics =>
  Object.fromEntries(TA_PRIORITY_METRIC_KEYS.map((k, i) => [k, values[i]])) as TaPriorityMetrics;

describe('the model constant', () => {
  it('is the fitted model, number for number', () => {
    expect(TA_PRIORITY_MODEL_V1.version).toBe(fitted.version);
    expect([...TA_PRIORITY_MODEL_V1.metric_keys]).toEqual(fitted.metric_keys);
    expect(TA_PRIORITY_MODEL_V1.fill_when_not_scored).toEqual(fitted.fill_when_not_scored);
    expect(TA_PRIORITY_MODEL_V1.coef_score).toEqual(fitted.coef_score);
    expect(TA_PRIORITY_MODEL_V1.coef_not_scored).toEqual(fitted.coef_not_scored);
    expect(TA_PRIORITY_MODEL_V1.intercept).toBe(fitted.intercept);
    expect(TA_PRIORITY_MODEL_V1.band_high_at_or_above).toBe(fitted.band_high_at_or_above);
    expect(TA_PRIORITY_MODEL_V1.band_low_below).toBe(fitted.band_low_below);
    expect(TA_PRIORITY_MODEL_V1.validation.n_candidates).toBe(fitted.n_candidates);
    expect(TA_PRIORITY_MODEL_V1.validation.bands.map((b) => [b.band, b.n, b.moved_forward_pct, b.passed_ta_screen_pct]))
      .toEqual(fitted.validation.bands.map((b: any) => [b.band, b.n, b.moved_forward_pct, b.passed_ta_screen_pct]));
  });

  it('is validated on exactly one Ashby job, and frozen', () => {
    expect(TA_PRIORITY_MODEL_V1.validated_ashby_job_ids).toEqual(['22fcd2e7-ed30-4852-8be0-c8cbca3033a2']);
    expect(Object.isFrozen(TA_PRIORITY_MODEL_V1)).toBe(true);
    expect(Object.isFrozen(TA_PRIORITY_MODEL_V1.coef_score)).toBe(true);
    expect(() => { (TA_PRIORITY_MODEL_V1.coef_score as Record<string, number>).communication = 9; }).toThrow();
  });

  it('the golden file is for this model version', () => {
    expect(golden.model_version).toBe(TA_PRIORITY_MODEL_V1.version);
    expect(golden.cases).toHaveLength(189);
  });
});

describe('scoreTaPriority', () => {
  it('matches all 189 golden cases within 1e-6', () => {
    const misses = golden.cases.filter((c) => Math.abs(scoreTaPriority(c.metrics).score - c.expected_score) > 1e-6);
    expect(misses).toEqual([]);
  });

  it.each([
    [[1, 1, 1, 1, 1, 1], -1.0353, 6],
    [[3, 4, 4, 3, 4, 3], 1.867, 6],
    [[2, 1, 1, 1, 1, null], -0.5762, 5],
    [[3, null, 4, 4, 3, 3], 1.9665, 5],
    [[2, null, 3, 3, null, 3], 1.0374, 4],
    [[3, null, 2, null, 3, null], 1.126, 3],
    [[null, null, 4, null, 2, null], 1.6467, 2],
  ] as Array<[Array<1 | 2 | 3 | 4 | null>, number, number]>)('the worked example %j scores %d', (values, expected, scored) => {
    const r = scoreTaPriority(m(values));
    expect(r.score).toBeCloseTo(expected, 6);
    expect(r.usedKeys).toHaveLength(scored);
    expect([...r.usedKeys, ...r.notScored].sort()).toEqual([...TA_PRIORITY_METRIC_KEYS].sort());
  });

  it('lists the used and the not-scored keys in model order', () => {
    const r = scoreTaPriority(m([null, 2, null, 3, 1, null]));
    expect(r.usedKeys).toEqual(['compensation_fit', 'shift_fitment', 'stability']);
    expect(r.notScored).toEqual(['communication', 'profile_relevance', 'work_from_office_fitment']);
  });
});
