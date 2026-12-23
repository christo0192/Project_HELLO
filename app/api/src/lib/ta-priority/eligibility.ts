/**
 * lib/ta-priority/eligibility.ts — which assessments get a review priority at all (pure, no I/O).
 *
 * An assessment is scored only if ALL of these hold; otherwise it is "not applicable": no row, no tag, and
 * it does not count in any reference group.
 *   1. source is `phone`;  2. schema_version is 2;  3. score_scale_max is 4;
 *   4. it names a scorecard version;
 *   5. its metrics are an array of exactly the six model keys, each once;
 *   6. every score is null (not scored) or an integer 1..4, and a score is never paired with
 *      `insufficient_evidence` (that is a malformed entry, not a score);
 *   7. at least MIN_SCORED_KEYS of the six are scored.
 * scoring_status (`complete` / `incomplete_evidence`) and `partial` are not filtered: the training data was
 * not. The role allowlist is enforced by the input RPC, which only returns candidates of allowlisted roles.
 */
import { scoreTaPriority, type TaPriorityMetrics, type TaPriorityScore, type TaPriorityScoreResult } from './formula.js';
import { TA_PRIORITY_MODEL_V1, type TaPriorityKey, type TaPriorityModel } from './model.js';

/**
 * Designer rule (M058 ruling L.2): with one or two scored criteria a call can rank High on the
 * "not scored" weights alone. Those candidates abstain: no tag, not in the reference group, counted in the
 * pass log as `too_few_scored`.
 */
export const MIN_SCORED_KEYS = 3;

export type NotApplicableReason =
  | 'not_phone'
  | 'not_v2'
  | 'scale'
  | 'no_scorecard_version'
  | 'not_array'
  | 'keys'
  | 'score_value'
  | 'too_few_scored';

export interface NotApplicable {
  applicable: false;
  reason: NotApplicableReason;
}

export type Applicable = { applicable: true } & TaPriorityScoreResult;

/** The parts of an input row eligibility reads. Everything is `unknown`: the RPC answer is not trusted. */
export interface TaPriorityEligibilityInput {
  source: unknown;
  schema_version: unknown;
  score_scale_max: unknown;
  scorecard_version_id: unknown;
  metrics: unknown;
}

function isScore(value: unknown): value is TaPriorityScore {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4;
}

function notApplicable(reason: NotApplicableReason): NotApplicable {
  return { applicable: false, reason };
}

export function evaluateTaPriority(
  input: TaPriorityEligibilityInput,
  model: TaPriorityModel = TA_PRIORITY_MODEL_V1,
): Applicable | NotApplicable {
  if (input.source !== 'phone') return notApplicable('not_phone');
  if (input.schema_version !== 2) return notApplicable('not_v2');
  if (input.score_scale_max !== 4) return notApplicable('scale');
  if (typeof input.scorecard_version_id !== 'string' || input.scorecard_version_id === '') {
    return notApplicable('no_scorecard_version');
  }
  if (!Array.isArray(input.metrics)) return notApplicable('not_array');
  const entries = input.metrics as unknown[];
  if (entries.length !== model.metric_keys.length) return notApplicable('keys');

  const wanted = new Set<string>(model.metric_keys);
  const seen = new Map<TaPriorityKey, TaPriorityScore | null>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return notApplicable('keys');
    const e = entry as { key?: unknown; score?: unknown; evidence_status?: unknown };
    if (typeof e.key !== 'string' || !wanted.has(e.key) || seen.has(e.key as TaPriorityKey)) return notApplicable('keys');
    const key = e.key as TaPriorityKey;
    // "Not scored" is exactly null (the RPC projects a missing score as JSON null).
    if (e.score === null) {
      seen.set(key, null);
      continue;
    }
    if (!isScore(e.score)) return notApplicable('score_value');
    if (e.evidence_status === 'insufficient_evidence') return notApplicable('score_value');
    seen.set(key, e.score);
  }
  if (seen.size !== model.metric_keys.length) return notApplicable('keys');

  const metrics = Object.fromEntries(model.metric_keys.map((k) => [k, seen.get(k) ?? null])) as TaPriorityMetrics;
  const scored = model.metric_keys.filter((k) => metrics[k] !== null).length;
  if (scored < MIN_SCORED_KEYS) return notApplicable('too_few_scored');
  return { applicable: true, ...scoreTaPriority(metrics, model) };
}
