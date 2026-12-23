/**
 * lib/ta-priority/model.ts — the TA review priority formula, version 1 (M058).
 *
 * WHAT IT IS
 * A fixed formula over the six scorecard criteria stored on a candidate's latest phone assessment. It
 * orders manual review of TA-pending candidates; it never decides anything. The numbers are a byte copy of
 * the fitted model (fixtures/model-v1.json, checked by the formula test): changing any of them is a new
 * model version with its own proof, never an edit here.
 *
 * WHERE IT WAS CHECKED
 * Fitted and validated on one Ashby job only (`validated_ashby_job_ids`). The worker's allowlist is the
 * intersection of the environment list with this list (config.ts), so a new job needs a code change and a
 * new proof, never an environment change alone. The validation figures below are the ones the hover may
 * quote (162 past candidates of that job); they are not a promise of accuracy.
 */

export const TA_PRIORITY_METRIC_KEYS = [
  'communication',
  'compensation_fit',
  'profile_relevance',
  'shift_fitment',
  'stability',
  'work_from_office_fitment',
] as const;

export type TaPriorityKey = (typeof TA_PRIORITY_METRIC_KEYS)[number];

export interface TaPriorityValidationBand {
  readonly band: 'High' | 'Medium' | 'Low';
  readonly n: number;
  readonly moved_forward_pct: number;
  readonly passed_ta_screen_pct: number;
}

export interface TaPriorityModel {
  readonly version: string;
  readonly metric_keys: readonly TaPriorityKey[];
  readonly fill_when_not_scored: Readonly<Record<TaPriorityKey, number>>;
  readonly coef_score: Readonly<Record<TaPriorityKey, number>>;
  readonly coef_not_scored: Readonly<Record<TaPriorityKey, number>>;
  readonly intercept: number;
  readonly band_high_at_or_above: number;
  readonly band_low_below: number;
  /** The Ashby jobs the formula was fitted and validated on. Nothing outside this list is ever tagged. */
  readonly validated_ashby_job_ids: readonly string[];
  readonly validation: {
    readonly n_candidates: number;
    readonly bands: readonly TaPriorityValidationBand[];
  };
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) freeze(inner);
    Object.freeze(value);
  }
  return value;
}

export const TA_PRIORITY_MODEL_V1: TaPriorityModel = freeze({
  version: 'ta-priority-v1',
  metric_keys: TA_PRIORITY_METRIC_KEYS,
  fill_when_not_scored: {
    communication: 3.0,
    compensation_fit: 3.0,
    profile_relevance: 3.0,
    shift_fitment: 3.0,
    stability: 2.0,
    work_from_office_fitment: 3.0,
  },
  coef_score: {
    communication: 0.1105,
    compensation_fit: 0.1164,
    profile_relevance: 0.3006,
    shift_fitment: 0.1413,
    stability: 0.2261,
    work_from_office_fitment: 0.2347,
  },
  coef_not_scored: {
    communication: 0.1456,
    compensation_fit: 0.3007,
    profile_relevance: 0.0,
    shift_fitment: 0.0228,
    stability: -0.1506,
    work_from_office_fitment: -0.1208,
  },
  intercept: -2.1649,
  band_high_at_or_above: 1.2337,
  band_low_below: 0.8696,
  validated_ashby_job_ids: ['22fcd2e7-ed30-4852-8be0-c8cbca3033a2'],
  validation: {
    n_candidates: 162,
    bands: [
      { band: 'High', n: 49, moved_forward_pct: 88, passed_ta_screen_pct: 53 },
      { band: 'Medium', n: 64, moved_forward_pct: 77, passed_ta_screen_pct: 38 },
      { band: 'Low', n: 49, moved_forward_pct: 39, passed_ta_screen_pct: 12 },
    ],
  },
});
