/**
 * The Candidates rubric filter (owner-approved picture "Variant A, pick a job first", 2026-12-11).
 *
 * ONE set of rules, pure and exported, so the server-side list can reproduce it in SQL later:
 *   * the filter exists only once a job is chosen; its metrics are that job's agent's (role's);
 *   * a candidate matches a metric only when its OWN rubric was scored by that same role
 *     (`rubric.role_id === job role`), it has a rating for that metric key, and that rating is ticked;
 *   * several ticks on one metric: any of them; several metrics: all of them (and every other filter);
 *   * no rating never matches: not enough evidence (null), no four-level scorecard (rubric null: an
 *     older five-point or legacy screening, or none yet), or a rubric from another role.
 *
 * URL: `rubric=<key>:<levels>;<key>:<levels>`, levels 1..4 joined by `.` (for example
 * `rubric=communication:3.4;technical_depth:4`). Read leniently: a malformed entry, an unknown level or
 * a repeated key is dropped, never thrown. Keys the chosen job's agent does not rate are dropped by the
 * page once the job's metrics are known (`pruneRubricSelection`).
 */
import type { Candidate, RubricMetric } from '../../types';
import { SCORE_LABELS } from '../../types';

export type RubricLevel = 1 | 2 | 3 | 4;

export const RUBRIC_LEVELS: ReadonlyArray<{ level: RubricLevel; label: string }> = [
  { level: 1, label: SCORE_LABELS[1] },
  { level: 2, label: SCORE_LABELS[2] },
  { level: 3, label: SCORE_LABELS[3] },
  { level: 4, label: SCORE_LABELS[4] },
];

/** One metric's ticked ratings: levels ascending, never empty. */
export interface RubricChoice {
  key: string;
  levels: RubricLevel[];
}

/** Every ticked metric, in the order they were chosen (the page keeps the agent's metric order). */
export type RubricSelection = readonly RubricChoice[];

const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
const LEVEL_SET: ReadonlySet<string> = new Set(['1', '2', '3', '4']);

function isLevel(value: unknown): value is RubricLevel {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** The `rubric` URL value as a selection. Anything malformed is dropped. */
export function parseRubricParam(raw: string | null | undefined): RubricChoice[] {
  if (!raw) return [];
  const out: RubricChoice[] = [];
  for (const entry of raw.split(';')) {
    const at = entry.indexOf(':');
    if (at < 0) continue;
    const key = entry.slice(0, at).trim();
    if (!METRIC_KEY_RE.test(key) || out.some((c) => c.key === key)) continue;
    const parts = entry.slice(at + 1).split('.').map((x) => x.trim());
    if (parts.some((x) => !LEVEL_SET.has(x))) continue;
    const levels = [...new Set(parts.map(Number))].sort((a, b) => a - b) as RubricLevel[];
    if (levels.length > 0) out.push({ key, levels });
  }
  return out;
}

/** The selection as its URL value ('' when nothing is ticked). */
export function formatRubricParam(selection: RubricSelection): string {
  return selection
    .filter((c) => c.levels.length > 0)
    .map((c) => `${c.key}:${[...c.levels].sort((a, b) => a - b).join('.')}`)
    .join(';');
}

/** Tick or untick one rating; a metric left with no rating leaves the selection. `order` keeps metrics in the agent's order. */
export function toggleRubricLevel(
  selection: RubricSelection,
  key: string,
  level: RubricLevel,
  order: readonly string[] = [],
): RubricChoice[] {
  const existing = selection.find((c) => c.key === key);
  const levels = existing
    ? existing.levels.includes(level)
      ? existing.levels.filter((l) => l !== level)
      : [...existing.levels, level].sort((a, b) => a - b)
    : [level];
  const others = selection.filter((c) => c.key !== key);
  const next = levels.length > 0 ? [...others, { key, levels }] : others;
  const rank = (k: string) => {
    const i = order.indexOf(k);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return [...next].sort((a, b) => rank(a.key) - rank(b.key));
}

/** Remove one metric's ticks (its chip's ×). */
export function removeRubricMetric(selection: RubricSelection, key: string): RubricChoice[] {
  return selection.filter((c) => c.key !== key);
}

/** Keep only the metrics the chosen job's agent rates (an unknown key from an old link is dropped). */
export function pruneRubricSelection(selection: RubricSelection, metrics: readonly Pick<RubricMetric, 'key'>[]): RubricChoice[] {
  const known = new Set(metrics.map((m) => m.key));
  return selection.filter((c) => known.has(c.key));
}

/**
 * THE rule. True when the candidate fits every ticked metric of the chosen job's agent (`roleId`); an
 * empty selection lets everyone through. With metrics ticked and no role (no job chosen) nobody fits.
 */
export function matchesRubricFilter(
  candidate: Pick<Candidate, 'rubric'>,
  selection: RubricSelection,
  roleId: string | null | undefined,
): boolean {
  if (selection.length === 0) return true;
  if (!roleId) return false;
  const rubric = candidate.rubric;
  if (!rubric || rubric.role_id !== roleId) return false;
  return selection.every((choice) => {
    const score = rubric.scores[choice.key];
    return isLevel(score) && choice.levels.includes(score);
  });
}

/** The candidate's rating for one metric of the given role, or null (no rating counts nowhere). */
export function rubricRating(candidate: Pick<Candidate, 'rubric'>, key: string, roleId: string): RubricLevel | null {
  const rubric = candidate.rubric;
  if (!rubric || rubric.role_id !== roleId) return null;
  const score = rubric.scores[key];
  return isLevel(score) ? score : null;
}

/** Per metric, how many of these candidates got each rating (index 0 = Poor .. 3 = Excellent). */
export function rubricLevelCounts(
  candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>,
  keys: readonly string[],
  roleId: string,
): Map<string, [number, number, number, number]> {
  const counts = new Map<string, [number, number, number, number]>(keys.map((k) => [k, [0, 0, 0, 0]]));
  for (const c of candidates) {
    for (const key of keys) {
      const rating = rubricRating(c, key, roleId);
      if (rating !== null) counts.get(key)![rating - 1] += 1;
    }
  }
  return counts;
}

/** How many of these candidates have a rubric from this role (the "Of N with a rubric" line). */
export function rubricScoredCount(candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>, roleId: string): number {
  return candidates.filter((c) => c.rubric?.role_id === roleId).length;
}

/**
 * The metrics the group offers: every metric of the agent's active scorecard, then a retired one only
 * when one of these candidates still carries a rating for it, or a link ticked it.
 */
export function offeredRubricMetrics(
  metrics: readonly RubricMetric[],
  candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>,
  roleId: string,
  selection: RubricSelection = [],
): RubricMetric[] {
  return metrics.filter(
    (m) =>
      !m.retired
      || selection.some((c) => c.key === m.key)
      || candidates.some((c) => rubricRating(c, m.key, roleId) !== null),
  );
}

/** A chip: "Communication: Good, Excellent". */
export function rubricChipLabel(name: string, levels: readonly RubricLevel[]): string {
  return `${name}: ${[...levels].sort((a, b) => a - b).map((l) => SCORE_LABELS[l]).join(', ')}`;
}

/** Weight as the group shows it: "25%", "33.3%". */
export function formatWeightPct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

/** True when the loaded rows carry the server's `rubric` (an older API or a failed read leaves it off every row). */
export function rowsCarryRubric(candidates: ReadonlyArray<{ rubric?: unknown }>): boolean {
  return candidates.length > 0 && candidates.every((c) => c.rubric !== undefined);
}
