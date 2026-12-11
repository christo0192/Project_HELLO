/**
 * The Candidates list's rubric filter (0183): per-metric ratings of each candidate's latest phone
 * scorecard, and the metrics each job's agent (role) is rated on.
 *
 * WHAT LEAVES. A list row gains `rubric: { role_id, ratings: { <metric_key>: [<1..4 | null>, <def>] } }`
 * for the SAME assessment its `latest_recommendation` comes from (the newest non-R1 assessment), only
 * when that assessment is a four-level role scorecard (schema_version 2, score_scale_max 4). The
 * database maps each result to its metric by `configMetricId` within the assessment's own scorecard
 * version (screening_v2.assessment_rubric, 0183), never by name. `role_id` is the role that owns that
 * version; `<def>` is the fingerprint of the metric definition (instruction and rubric text) the rating
 * was scored under, so the page counts a rating only against the same definition its job's agent uses
 * now. A job's `rubric_metrics` carry that current fingerprint as `def`.
 *
 * WHO SEES IT. Exactly who can already open the candidate's scorecard: GET /api/candidates/:id returns
 * every assessment row (metric results, ratings, metric names and weights) to viewer and above, an
 * interviewer only for owned candidates. The list is owner-scoped the same way, and a candidate under a
 * decision-use block gets no rubric (as it gets no recommendation or score): its ratings are not read.
 *
 * FAILURE. Additive: a failed, refused or thrown read leaves the field off EVERY row (never a partial
 * set, never a row that looks unrated) and logs one line with no ids. The page then hides the group.
 */
import { createLogger } from './logger.js';
import { chunkIds, mapChunks } from './id-batches.js';

const logger = createLogger('candidate_rubric');

/**
 * Ids per call: the database functions' own bound. A call goes as a POST body (no URL limit), and
 * `assessment_rubrics` answers one row per id, so 500 can never reach PostgREST's 1,000-row page;
 * 1,300 candidates are three calls in one wave.
 */
export const RUBRIC_BATCH_SIZE = 500;

export type RubricScore = 1 | 2 | 3 | 4;

/** A rating and the fingerprint of the metric definition it was scored under. */
export type RubricRating = [RubricScore | null, string];

export interface CandidateRubric {
  role_id: string;
  ratings: Record<string, RubricRating>;
}

export interface RubricMetric {
  key: string;
  name: string;
  /** Percent of the scorecard (weight_bps / 100). */
  weight_pct: number;
  /** True for a metric only an older version of the role's scorecard has. */
  retired: boolean;
  /** The definition's fingerprint: the active one, or for a retired metric its newest version's. */
  def: string;
}

/** Anything with Supabase's `rpc` (the service-role client, or a test double). */
export interface RubricRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
/** screening_v2.rubric_metric_def: the first 12 hex digits of an md5. */
const DEF_RE = /^[0-9a-f]{12}$/;

function isScore(value: unknown): value is RubricScore {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** One stored rubric as the list carries it, or null when it is not exactly that shape. */
export function parseRubric(value: unknown): CandidateRubric | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.role_id !== 'string' || record.role_id === '') return null;
  const raw = record.ratings;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ratings: Record<string, RubricRating> = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!METRIC_KEY_RE.test(key) || !Array.isArray(entry) || entry.length !== 2) continue;
    const [score, def] = entry as [unknown, unknown];
    // A rating without a recognisable definition can never be compared, so it is dropped.
    if (typeof def !== 'string' || !DEF_RE.test(def)) continue;
    ratings[key] = [isScore(score) ? score : null, def];
  }
  return { role_id: record.role_id, ratings };
}

type Failure = 'query_failed' | 'lookup_threw';

function logFailure(category: string, type: Failure): void {
  logger.warn('db_error', { error_category: category, error_type: type });
}

/**
 * The rubric of each given assessment, keyed by assessment id (an assessment with no four-level
 * scorecard is simply absent), or null when the read could not be completed.
 */
export async function loadAssessmentRubrics(
  client: RubricRpcClient,
  assessmentIds: readonly string[],
): Promise<Map<string, CandidateRubric> | null> {
  const ids = [...new Set(assessmentIds)];
  const out = new Map<string, CandidateRubric>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, RUBRIC_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('assessment_rubrics', { p_assessment_ids: chunk });
      // One row per id at most: more than that is not an answer this read can trust.
      if (error || !Array.isArray(data) || data.length > chunk.length) return null;
      return data as Array<{ assessment_id?: unknown; rubric?: unknown }>;
    }, { stopWhen: (rows) => rows === null });
    if (batches.some((rows) => !rows)) {
      logFailure('candidate_rubric_read', 'query_failed');
      return null;
    }
    for (const rows of batches) {
      for (const row of rows ?? []) {
        if (typeof row.assessment_id !== 'string') continue;
        const rubric = parseRubric(row.rubric);
        if (rubric) out.set(row.assessment_id, rubric);
      }
    }
    return out;
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    logFailure('candidate_rubric_read', 'lookup_threw');
    return null;
  }
}

/**
 * Per role: its active scorecard's metrics in display order, then the metrics only older versions
 * have (retired), each with its definition fingerprint. The database answers ONE jsonb value per call
 * (no row cap can cut it). Null when the read could not be completed.
 */
export async function loadRoleRubricMetrics(
  client: RubricRpcClient,
  roleIds: readonly string[],
): Promise<Map<string, RubricMetric[]> | null> {
  const ids = [...new Set(roleIds)];
  const out = new Map<string, RubricMetric[]>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, RUBRIC_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('role_rubric_metrics', { p_role_ids: chunk });
      if (error || !data || typeof data !== 'object' || Array.isArray(data)) return null;
      return data as Record<string, unknown>;
    }, { stopWhen: (byRole) => byRole === null });
    if (batches.some((byRole) => !byRole)) {
      logFailure('role_rubric_metrics_read', 'query_failed');
      return null;
    }
    const asked = new Set(ids);
    for (const byRole of batches) {
      for (const [roleId, raw] of Object.entries(byRole ?? {})) {
        if (!asked.has(roleId) || !Array.isArray(raw)) continue;
        const list: RubricMetric[] = [];
        for (const item of raw as Array<Record<string, unknown>>) {
          if (!item || typeof item.key !== 'string' || !METRIC_KEY_RE.test(item.key)) continue;
          if (typeof item.name !== 'string' || typeof item.weight_bps !== 'number') continue;
          if (typeof item.def !== 'string' || !DEF_RE.test(item.def)) continue;
          if (list.some((m) => m.key === item.key)) continue;
          list.push({
            key: item.key,
            name: item.name,
            weight_pct: Math.round(item.weight_bps) / 100,
            retired: item.retired === true,
            def: item.def,
          });
        }
        out.set(roleId, list);
      }
    }
    return out;
  } catch {
    logFailure('role_rubric_metrics_read', 'lookup_threw');
    return null;
  }
}
