import { describe, expect, it } from 'vitest';
import { agreementWith, OVERRIDE_MIN_QUOTES, verdictFromLevels, type AgreementInput } from '../verdict.js';
import { packetOf } from './fixtures.js';
import { calculateWeightedScore, recommendationForOverall, weightedScoreToOverall } from '../../../scorecards/domain.js';

const metrics = packetOf().scorecardMetrics;
const lv = (c: number | null, f: number | null, p: number | null, s: number | null) => [
  { key: 'communication', level: c, finding: 'x' }, { key: 'compensation_fit', level: f, finding: 'x' },
  { key: 'profile_relevance', level: p, finding: 'x' }, { key: 'shift_fitment', level: s, finding: 'x' },
];

describe('verdict from Hiku\'s own levels, with the scorecard\'s weights and formula', () => {
  it('weights 40/20/20/20: levels 3,2,2,3 give 2.6, overall 53, borderline', () => {
    expect(verdictFromLevels(metrics, lv(3, 2, 2, 3))).toEqual({ ok: true, verdict: 'borderline', weightedScore: 2.6, overall: 53 });
  });

  it('matches the scorer\'s own functions and thresholds (65 and 45) on every level mix', () => {
    const grid = [1, 2, 3, 4];
    let checked = 0;
    for (const a of grid) for (const b of grid) for (const c of grid) for (const d of grid) {
      const r = verdictFromLevels(metrics, lv(a, b, c, d));
      const results = metrics.map((m, i) => ({ configMetricId: m.id, score: [a, b, c, d][i] as 1 | 2 | 3 | 4, evidenceStatus: 'scored' as const, rationale: 'x', evidenceRefs: [] }));
      const overall = weightedScoreToOverall(calculateWeightedScore(metrics, results), 4)!;
      const rec = recommendationForOverall(overall);
      expect(r).toMatchObject({ ok: true, overall, verdict: rec === 'advance' ? 'select' : rec === 'hold' ? 'borderline' : 'reject' });
      checked += 1;
    }
    expect(checked).toBe(256);
    expect(verdictFromLevels(metrics, lv(4, 4, 4, 4))).toMatchObject({ verdict: 'select', overall: 100 });
    expect(verdictFromLevels(metrics, lv(1, 1, 1, 1))).toMatchObject({ verdict: 'reject', overall: 0 });
  });

  it('a metric with no level, or one the reviewer left out, drops out of the weighting like the scorer\'s', () => {
    expect(verdictFromLevels(metrics, lv(4, null, null, null))).toMatchObject({ ok: true, verdict: 'select', weightedScore: 4 });
    expect(verdictFromLevels(metrics, [{ key: 'communication', level: 1, finding: 'x' }])).toMatchObject({ ok: true, verdict: 'reject' });
  });

  it('no level on any metric: no verdict', () => {
    expect(verdictFromLevels(metrics, lv(null, null, null, null))).toEqual({ ok: false, code: 'no_scored_metric' });
  });

  it('a scorecard whose weights do not total 10,000 cannot be scored', () => {
    const broken = metrics.map((m, i) => (i === 0 ? { ...m, weightBps: 1 } : m));
    expect(verdictFromLevels(broken, lv(3, 3, 3, 3))).toEqual({ ok: false, code: 'scorecard_invalid' });
  });
});

describe('agreement with the scorer', () => {
  const base: AgreementInput = {
    verdict: 'select',
    scorerRecommendation: 'hold',
    confidence: 'high',
    metrics: [
      { key: 'communication', level: 4, scorerLevel: 3, verifiedQuotes: 2 },
      { key: 'shift_fitment', level: 3, scorerLevel: 3, verifiedQuotes: 1 },
    ],
  };

  it('agrees when the verdicts match', () => {
    expect(agreementWith({ ...base, verdict: 'borderline' })).toEqual({ agreement: 'agrees', overrideMetrics: [] });
  });

  it('an override needs medium or high confidence and 2 verified quotes on a metric that differs in that direction', () => {
    expect(agreementWith(base)).toEqual({ agreement: 'more_positive', overrideMetrics: ['communication'] });
    expect(agreementWith({ ...base, confidence: 'medium' }).agreement).toBe('more_positive');
    expect(agreementWith({ ...base, verdict: 'reject', scorerRecommendation: 'hold', metrics: [{ key: 'communication', level: 1, scorerLevel: 3, verifiedQuotes: 3 }] })).toEqual({ agreement: 'more_negative', overrideMetrics: ['communication'] });
  });

  it('a differing verdict at LOW confidence is uncertain, never an override', () => {
    expect(agreementWith({ ...base, confidence: 'low' })).toEqual({ agreement: 'uncertain', overrideMetrics: [] });
  });

  it('a differing verdict with fewer than 2 quotes, or only on a metric that differs the other way, is uncertain', () => {
    expect(OVERRIDE_MIN_QUOTES).toBe(2);
    expect(agreementWith({ ...base, metrics: [{ key: 'communication', level: 4, scorerLevel: 3, verifiedQuotes: 1 }] }).agreement).toBe('uncertain');
    expect(agreementWith({ ...base, metrics: [{ key: 'communication', level: 2, scorerLevel: 3, verifiedQuotes: 4 }] }).agreement).toBe('uncertain');
    expect(agreementWith({ ...base, metrics: [{ key: 'communication', level: 4, scorerLevel: null, verifiedQuotes: 4 }] }).agreement).toBe('uncertain');
    expect(agreementWith({ ...base, metrics: [] }).agreement).toBe('uncertain');
  });

  it('not comparable when the scorer gave no verdict or Hiku could not judge', () => {
    expect(agreementWith({ ...base, scorerRecommendation: null })).toEqual({ agreement: 'not_comparable', overrideMetrics: [] });
    expect(agreementWith({ ...base, verdict: 'cannot_judge' })).toEqual({ agreement: 'not_comparable', overrideMetrics: [] });
  });
});
