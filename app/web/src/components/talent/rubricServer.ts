/**
 * The Rubric group from the SERVER's numbers (M045 S11b): the one adapter between the counts the
 * server answers (`/api/candidates/facets` `rubric`) and what the legacy page computes from its loaded
 * rows with rubricFilter.ts (`offeredRubricMetrics`, `rubricLevelCounts`, `rubricScoredCount`,
 * `earlierDefinitionCount`). The server counts over the same set the legacy page counts over (the
 * owner, role, job and job-state scope, not narrowed by any other filter, the search or the ticks), so
 * the same numbers come out; the legacy path does not use this file.
 *
 * Names, weights and the retired flag come from the jobs answer (`rubric_metrics`), as on the legacy
 * page; only the counts and the two lines' figures come from the server.
 */
import type { RubricMetric } from '../../types';
import type { ServerRubricGroup } from '../../lib/candidate-list-server';

type Counts = [number, number, number, number];
const ZERO: Counts = [0, 0, 0, 0];

/** Each metric's counts per level (Poor .. Excellent), by key; zeros for a metric the server did not list. */
export function serverRubricCounts(group: ServerRubricGroup, keys: readonly string[]): Map<string, Counts> {
  const byKey = new Map(group.metrics.map((m) => [m.key, m.counts] as const));
  return new Map(keys.map((key) => [key, [...(byKey.get(key) ?? ZERO)] as Counts]));
}

/**
 * The metrics the group offers (`offeredRubricMetrics`): every metric of the agent's active
 * scorecard, then a retired one only when a candidate in the scope has a counted rating for it, so a
 * retired metric is never offered with all-zero counts.
 */
export function offeredServerRubricMetrics(metrics: readonly RubricMetric[], group: ServerRubricGroup): RubricMetric[] {
  const counts = serverRubricCounts(group, metrics.map((m) => m.key));
  return metrics.filter((m) => !m.retired || (counts.get(m.key) ?? ZERO).some((n) => n > 0));
}
