/**
 * lib/ta-priority/formula.ts — the raw review priority score (pure arithmetic, no I/O).
 *
 * score = intercept + sum over the six keys, in model order, of
 *           coef_score[k] * m[k]                                 when the criterion was scored (1..4)
 *           coef_score[k] * fill[k] + coef_not_scored[k]          when it was not scored (null)
 *
 * The score is returned unrounded; banding rounds it to the stored 4 decimal places. Eligibility (which
 * assessments get a score at all) is eligibility.ts, not here.
 */
import { TA_PRIORITY_MODEL_V1, type TaPriorityKey, type TaPriorityModel } from './model.js';

export type { TaPriorityKey } from './model.js';

export type TaPriorityScore = 1 | 2 | 3 | 4;
export type TaPriorityMetrics = Record<TaPriorityKey, TaPriorityScore | null>;

export interface TaPriorityScoreResult {
  score: number;
  usedKeys: TaPriorityKey[];
  notScored: TaPriorityKey[];
}

export function scoreTaPriority(m: TaPriorityMetrics, model: TaPriorityModel = TA_PRIORITY_MODEL_V1): TaPriorityScoreResult {
  let score = model.intercept;
  const usedKeys: TaPriorityKey[] = [];
  const notScored: TaPriorityKey[] = [];
  for (const key of model.metric_keys) {
    const value = m[key];
    if (value === null) {
      score += model.coef_score[key] * model.fill_when_not_scored[key] + model.coef_not_scored[key];
      notScored.push(key);
    } else {
      score += model.coef_score[key] * value;
      usedKeys.push(key);
    }
  }
  return { score, usedKeys, notScored };
}
