/**
 * The Candidates list's rubric filter (0183): per-metric ratings of each candidate's latest phone
 * scorecard, and the metrics each job's agent (role) is rated on.
 *
 * WHAT LEAVES. A list row gains `rubric: { role_id, scores: { <metric_key>: 1..4 | null } }` for the
 * SAME assessment its `latest_recommendation` comes from (the newest non-R1 assessment), only when
 * that assessment is a four-level role scorecard (schema_version 2, score_scale_max 4). The database
 * maps each result to its metric by `configMetricId` within the assessment's own scorecard version
 * (screening_v2.assessment_rubric, 0183), never by name. `role_id` is the role that owns that version,
 * so the page only ever reads a rating against the rubric it was scored on.
 *
 * WHO SEES IT. Exactly who can already open the candidate's scorecard: GET /api/candidates/:id returns
 * every assessment row (metric results, ratings, metric names and weights) to viewer and above, an
 * interviewer only for owned candidates. The list is owner-scoped the same way, and a candidate under a
 * decision-use block gets no rubric (as it gets no recommendation or score).
 *
 * FAILURE. Additive: a failed, refused or thrown read leaves the field off EVERY row (never a partial
 * set, never a row that looks unrated) and logs one line with no ids. The page then hides the group.
 */
import { createLogger } from './logger.js';
import { chunkIds, mapChunks } from './id-batches.js';

const logger = createLogger('candidate_rubric');

/** The database function's own per-call bound is 500; the list reads in batches of 100. */
export const RUBRIC_BATCH_SIZE = 100;

export type RubricScore = 1 | 2 | 3 | 4;

export interface CandidateRubric {
  role_id: string;
  scores: Record<string, RubricScore | null>;
}

export interface RubricMetric {
  key: string;
  name: string;
  /** Percent of the scorecard (weight_bps / 100). */
  weight_pct: number;
  /** True for a metric only an older version of the role's scorecard has. */
  retired: boolean;
}

/** Anything with Supabase's `rpc` (the service-role client, or a test double). */
export interface RubricRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;

function isScore(value: unknown): value is RubricScore {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** One stored rubric as the list carries it, or null when it is not exactly that shape. */
export function parseRubric(value: unknown): CandidateRubric | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.role_id !== 'string' || record.role_id === '') return null;
  const raw = record.scores;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const scores: Record<string, RubricScore | null> = {};
  for (const [key, score] of Object.entries(raw as Record<string, unknown>)) {
    if (!METRIC_KEY_RE.test(key)) continue;
    scores[key] = isScore(score) ? score : null;
  }
  return { role_id: record.role_id, scores };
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
      if (error || !Array.isArray(data)) return null;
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
 * have (retired). Null when the read could not be completed.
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
      if (error || !Array.isArray(data)) return null;
      return data as Array<Record<string, unknown>>;
    }, { stopWhen: (rows) => rows === null });
    if (batches.some((rows) => !rows)) {
      logFailure('role_rubric_metrics_read', 'query_failed');
      return null;
    }
    for (const rows of batches) {
      for (const row of rows ?? []) {
        if (typeof row.role_id !== 'string' || typeof row.metric_key !== 'string' || !METRIC_KEY_RE.test(row.metric_key)) continue;
        if (typeof row.name !== 'string' || typeof row.weight_bps !== 'number') continue;
        const list = out.get(row.role_id) ?? [];
        if (list.some((m) => m.key === row.metric_key)) continue;
        list.push({
          key: row.metric_key,
          name: row.name,
          weight_pct: Math.round(row.weight_bps) / 100,
          retired: row.retired === true,
        });
        out.set(row.role_id, list);
      }
    }
    return out;
  } catch {
    logFailure('role_rubric_metrics_read', 'lookup_threw');
    return null;
  }
}
