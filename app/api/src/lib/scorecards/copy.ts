/**
 * copy.ts — copy a role's active scorecard onto another role (0169, agent
 * Duplicate).
 *
 * The copy is the source's FROZEN snapshot (library id, key, name,
 * instruction, rubric, weight, order) with new metric ids and a recomputed
 * configuration hash. It is not re-resolved against the metric library, so the
 * copy scores exactly like the source even if a library metric was edited or
 * archived since.
 *
 * DELIBERATELY A SEPARATE WRITER from `PUT /roles/:roleId/scorecard`
 * (routes/scorecards.ts). The three writes below (version row, metric rows in
 * one statement, role pointer) follow that route step for step, but the route
 * is left untouched so its behaviour and its tests cannot move. The same
 * accepted non-atomicity applies; the caller (routes/roles.ts duplicate)
 * deletes the new role when this throws.
 */
import { randomUUID } from 'node:crypto';
import type { RoleScorecardMetric, RoleScorecardVersion } from './contracts.js';
import { hashRoleScorecard, validateRoleMetrics } from './domain.js';

export interface ScorecardCopyClient {
  from(table: string): any;
}

export interface ScorecardCopyResult {
  readonly versionId: string;
  readonly version: number;
  readonly configurationHash: string;
}

export class ScorecardCopyError extends Error {
  constructor(
    readonly step: 'validate' | 'version' | 'metrics' | 'pointer' | 'next_version',
    readonly cause?: unknown,
  ) {
    super(`scorecard copy failed at ${step}`);
    this.name = 'ScorecardCopyError';
  }
}

export async function copyRoleScorecard(
  client: ScorecardCopyClient,
  source: RoleScorecardVersion,
  targetRoleId: string,
  actorId: string,
): Promise<ScorecardCopyResult> {
  const built: RoleScorecardMetric[] = source.metrics.map((m) => ({
    id: randomUUID(),
    libraryMetricId: m.libraryMetricId,
    key: m.key,
    name: m.name,
    instruction: m.instruction,
    rubric: m.rubric,
    weightBps: m.weightBps,
    displayOrder: m.displayOrder,
  }));

  let ordered: readonly RoleScorecardMetric[];
  let configurationHash: string;
  try {
    ordered = validateRoleMetrics(built);
    configurationHash = hashRoleScorecard(built);
  } catch (err) {
    throw new ScorecardCopyError('validate', err);
  }

  const { data: maxRow, error: maxErr } = await client
    .from('role_scorecard_versions')
    .select('version')
    .eq('role_id', targetRoleId)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxErr) throw new ScorecardCopyError('next_version', maxErr);
  const version = ((maxRow?.version as number | undefined) ?? 0) + 1;
  const versionId = randomUUID();

  const { error: vErr } = await client.from('role_scorecard_versions').insert({
    id: versionId,
    role_id: targetRoleId,
    version,
    configuration_hash: configurationHash,
    created_by: actorId,
  });
  if (vErr) throw new ScorecardCopyError('version', vErr);

  // One statement: the exact-weights trigger validates the set as a unit.
  const { error: mErr } = await client.from('role_scorecard_version_metrics').insert(
    ordered.map((m) => ({
      id: m.id,
      scorecard_version_id: versionId,
      library_metric_id: m.libraryMetricId,
      metric_key: m.key,
      name: m.name,
      instruction: m.instruction,
      rubric: m.rubric,
      weight_bps: m.weightBps,
      display_order: m.displayOrder,
    })),
  );
  if (mErr) throw new ScorecardCopyError('metrics', mErr);

  const { data: updated, error: uErr } = await client
    .from('roles')
    .update({ active_scorecard_version_id: versionId })
    .eq('id', targetRoleId)
    .select('id')
    .maybeSingle();
  if (uErr || !updated) throw new ScorecardCopyError('pointer', uErr);

  return { versionId, version, configurationHash };
}
