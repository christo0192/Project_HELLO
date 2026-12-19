/**
 * Ask Hiku's own review (M047 S3), design A3: the verdict and the agreement with the scorer. Pure.
 *
 * The verdict is NOT a free model field. Hiku's own level for each metric is weighted with the scorecard's own
 * weights and formula (lib/scorecards/domain.ts: `calculateWeightedScore`, `weightedScoreToOverall`,
 * `recommendationForOverall`, Select at 65 or more, Borderline at 45 or more), so "Hiku says Select" means
 * exactly what "Christy says Select" means, and the difference shows metric by metric.
 *
 * Agreement with the scorer's recommendation:
 *   agrees          the same verdict.
 *   more_positive / more_negative   an OVERRIDE. Allowed only at medium or high confidence, and only when a
 *                   metric whose level differs from the scorer's, in the direction of the difference, has at
 *                   least 2 verified quotes.
 *   uncertain       the verdicts differ but the override rule is not met: shown as "can't tell", never as an
 *                   override.
 *   not_comparable  the scorer gave no verdict (human review, stored as null), or Hiku has none (cannot judge).
 */

import { calculateWeightedScore, recommendationForOverall, weightedScoreToOverall } from '../../scorecards/domain.js';
import type { RoleScorecardMetric, ScorecardMetricModelResult, ScoreValue } from '../../scorecards/contracts.js';
import type { Confidence } from './confidence.js';

export type HikuVerdict = 'select' | 'borderline' | 'reject' | 'cannot_judge';
export type ScorerRecommendation = 'advance' | 'hold' | 'reject';
export type Agreement = 'agrees' | 'more_positive' | 'more_negative' | 'uncertain' | 'not_comparable';

/** Verified quotes a metric needs for its difference to count as the reason for an override. */
export const OVERRIDE_MIN_QUOTES = 2;

const VERDICT_FOR: Record<'advance' | 'hold' | 'reject', Exclude<HikuVerdict, 'cannot_judge'>> = { advance: 'select', hold: 'borderline', reject: 'reject' };
const SCORER_FOR: Record<Exclude<HikuVerdict, 'cannot_judge'>, ScorerRecommendation> = { select: 'advance', borderline: 'hold', reject: 'reject' };
const RANK: Record<Exclude<HikuVerdict, 'cannot_judge'>, number> = { reject: 0, borderline: 1, select: 2 };

export const verdictAsScorer = (v: Exclude<HikuVerdict, 'cannot_judge'>): ScorerRecommendation => SCORER_FOR[v];
export const scorerAsVerdict = (r: ScorerRecommendation): Exclude<HikuVerdict, 'cannot_judge'> => VERDICT_FOR[r];

export interface ReviewerLevel {
  key: string;
  level: number | null;
  finding: string;
}

export type VerdictResult =
  | { ok: true; verdict: Exclude<HikuVerdict, 'cannot_judge'>; weightedScore: number; overall: number }
  /** `no_scored_metric`: no metric got a level. `scorecard_invalid`: the scorecard as given cannot be scored (its weights do not total 10,000, say). */
  | { ok: false; code: 'no_scored_metric' | 'scorecard_invalid' };

/**
 * The verdict from Hiku's own levels. A metric the reviewer did not return, or returned with a null level,
 * counts as "too little evidence" and drops out of the weighting, exactly as it does for the scorer.
 */
export function verdictFromLevels(metrics: readonly RoleScorecardMetric[], levels: readonly ReviewerLevel[]): VerdictResult {
  try {
    const byKey = new Map(levels.map((l) => [l.key, l]));
    const results: ScorecardMetricModelResult[] = metrics.map((m) => {
      const l = byKey.get(m.key);
      const level = l?.level ?? null;
      const scored = level !== null && Number.isInteger(level) && level >= 1 && level <= 4;
      return {
        configMetricId: m.id,
        score: scored ? (level as ScoreValue) : null,
        evidenceStatus: scored ? 'scored' : 'insufficient_evidence',
        rationale: l?.finding && l.finding.trim() !== '' ? l.finding.slice(0, 1_000) : 'no finding',
        evidenceRefs: [],
      };
    });
    const weighted = calculateWeightedScore(metrics, results);
    if (weighted === null) return { ok: false, code: 'no_scored_metric' };
    const overall = weightedScoreToOverall(weighted, 4);
    if (overall === null) return { ok: false, code: 'no_scored_metric' };
    const rec = recommendationForOverall(overall);
    if (rec === 'human_review') return { ok: false, code: 'no_scored_metric' };
    return { ok: true, verdict: VERDICT_FOR[rec], weightedScore: weighted, overall };
  } catch {
    return { ok: false, code: 'scorecard_invalid' };
  }
}

export interface AgreementInput {
  verdict: HikuVerdict;
  scorerRecommendation: ScorerRecommendation | null;
  confidence: Confidence;
  /** Per metric: Hiku's level, the scorer's level and the verified quotes Hiku kept for it. */
  metrics: ReadonlyArray<{ key: string; level: number | null; scorerLevel: number | null; verifiedQuotes: number }>;
}

export interface AgreementResult {
  agreement: Agreement;
  /** The metrics that carried an override (empty unless the agreement is more_positive or more_negative). */
  overrideMetrics: string[];
}

/** The agreement of Hiku's verdict with the scorer's recommendation, with the override rule of design A3. */
export function agreementWith(input: AgreementInput): AgreementResult {
  if (input.verdict === 'cannot_judge' || input.scorerRecommendation === null) return { agreement: 'not_comparable', overrideMetrics: [] };
  const scorer = VERDICT_FOR[input.scorerRecommendation];
  if (scorer === input.verdict) return { agreement: 'agrees', overrideMetrics: [] };

  const positive = RANK[input.verdict] > RANK[scorer];
  if (input.confidence === 'low') return { agreement: 'uncertain', overrideMetrics: [] };
  const carriers = input.metrics
    .filter((m) => m.level !== null && m.scorerLevel !== null && (positive ? m.level > m.scorerLevel : m.level < m.scorerLevel) && m.verifiedQuotes >= OVERRIDE_MIN_QUOTES)
    .map((m) => m.key);
  if (carriers.length === 0) return { agreement: 'uncertain', overrideMetrics: [] };
  return { agreement: positive ? 'more_positive' : 'more_negative', overrideMetrics: carriers };
}
