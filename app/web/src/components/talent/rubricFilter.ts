/**
 * The Candidates rubric filter (owner-approved picture "Variant A, pick a job first", 2026-12-11).
 *
 * ONE set of rules, pure and exported, so the server-side list can reproduce it in SQL later:
 *   * the filter exists only once a job is chosen; its metrics are that job's agent's (role's);
 *   * a candidate's rating for a metric COUNTS only when all of these hold:
 *       - its own rubric was scored by that same role (`rubric.role_id === job role`);
 *       - it has a level 1..4 for that metric key;
 *       - the rating was scored under the SAME definition of the metric (instruction and rubric text,
 *         its fingerprint `def`) as the agent's current one: the active version's, or for a retired
 *         metric the newest version's that has it. A scorecard edit (0150 rewrote Communication) gives
 *         a metric a new definition, and a rating under the old text would otherwise be pooled with
 *         ratings under the new one. A change of weight, name or order keeps the definition;
 *   * a ticked metric matches when the counted rating is one of the ticked levels; several ticks on one
 *     metric: any of them; several metrics: all of them (and every other filter);
 *   * no counted rating never matches: not enough evidence (null), no four-level scorecard (an older
 *     five-point or legacy screening, or none yet), another role's rubric, or an earlier definition.
 *     Ratings under an earlier definition are not silent: the panel says how many candidates carry one.
 *
 * URL: `rubric=<key>:<levels>;<key>:<levels>`, levels 1..4 joined by `.` (for example
 * `rubric=communication:3.4;technical_depth:4`). Read leniently: a malformed entry, an unknown level or
 * a repeated key is dropped, never thrown. Keys the chosen job does not offer are dropped by the page
 * once the job's metrics and the ratings are known (`pruneRubricSelection`), and never while they
 * cannot be read.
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

/** Why the panel's Rubric group has nothing to tick, in the words it shows. */
export const RUBRIC_NOTES = {
  no_job: 'Choose a job in the jobs list to filter by its rubric ratings.',
  no_rubric: "This job's agent has no rubric to filter by.",
  unavailable: 'Rubric ratings are unavailable right now.',
} as const;
export type RubricNote = keyof typeof RUBRIC_NOTES;

/** One metric's ticked ratings: levels ascending, never empty. */
export interface RubricChoice {
  key: string;
  levels: RubricLevel[];
}

/** Every ticked metric, in the order they were chosen (the page keeps the agent's metric order). */
export type RubricSelection = readonly RubricChoice[];

/** The chosen job's agent and the current definition of each of its metrics (key -> def). */
export interface RubricScope {
  roleId: string;
  defs: Readonly<Record<string, string>>;
}

const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
const LEVEL_SET: ReadonlySet<string> = new Set(['1', '2', '3', '4']);

function isLevel(value: unknown): value is RubricLevel {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** The scope of a job's metrics: its agent and each metric's current definition. */
export function rubricScopeOf(roleId: string, metrics: readonly Pick<RubricMetric, 'key' | 'def'>[]): RubricScope {
  return { roleId, defs: Object.fromEntries(metrics.map((m) => [m.key, m.def])) };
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

/** Keep only the metrics the chosen job offers (an unknown or unoffered key from a link is dropped). */
export function pruneRubricSelection(selection: RubricSelection, metrics: readonly Pick<RubricMetric, 'key'>[]): RubricChoice[] {
  const known = new Set(metrics.map((m) => m.key));
  return selection.filter((c) => known.has(c.key));
}

/** The level and definition a candidate carries for one metric of the scope's agent, or null. */
function entryOf(candidate: Pick<Candidate, 'rubric'>, key: string, scope: RubricScope): { level: RubricLevel; def: unknown } | null {
  const rubric = candidate.rubric;
  if (!rubric || rubric.role_id !== scope.roleId) return null;
  const entry = rubric.ratings?.[key];
  if (!Array.isArray(entry) || !isLevel(entry[0])) return null;
  return { level: entry[0], def: entry[1] };
}

/**
 * The candidate's COUNTED rating for one metric of the scope: its level when its rubric is the
 * scope's agent's, the level is 1..4, and it was scored under the metric's current definition; else null.
 */
export function rubricRating(candidate: Pick<Candidate, 'rubric'>, key: string, scope: RubricScope): RubricLevel | null {
  const entry = entryOf(candidate, key, scope);
  const current = scope.defs[key];
  return entry && typeof current === 'string' && entry.def === current ? entry.level : null;
}

/** True when the candidate has a level for this metric of the scope's agent under an EARLIER definition. */
export function ratedUnderEarlierDefinition(candidate: Pick<Candidate, 'rubric'>, key: string, scope: RubricScope): boolean {
  const entry = entryOf(candidate, key, scope);
  const current = scope.defs[key];
  return entry !== null && typeof current === 'string' && entry.def !== current;
}

/**
 * THE rule. True when the candidate fits every ticked metric of the chosen job's agent; an empty
 * selection lets everyone through. With metrics ticked and no scope (no job chosen) nobody fits.
 */
export function matchesRubricFilter(
  candidate: Pick<Candidate, 'rubric'>,
  selection: RubricSelection,
  scope: RubricScope | null | undefined,
): boolean {
  if (selection.length === 0) return true;
  if (!scope) return false;
  return selection.every((choice) => {
    const level = rubricRating(candidate, choice.key, scope);
    return level !== null && choice.levels.includes(level);
  });
}

/** Per metric, how many of these candidates have each COUNTED rating (index 0 = Poor .. 3 = Excellent). */
export function rubricLevelCounts(
  candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>,
  keys: readonly string[],
  scope: RubricScope,
): Map<string, [number, number, number, number]> {
  const counts = new Map<string, [number, number, number, number]>(keys.map((k) => [k, [0, 0, 0, 0]]));
  for (const c of candidates) {
    for (const key of keys) {
      const rating = rubricRating(c, key, scope);
      if (rating !== null) counts.get(key)![rating - 1] += 1;
    }
  }
  return counts;
}

/** How many of these candidates have a rubric from this role (the "Of N with a rubric" line). */
export function rubricScoredCount(candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>, roleId: string): number {
  return candidates.filter((c) => c.rubric?.role_id === roleId).length;
}

/** How many of these candidates carry at least one rating, on a shown metric, under an earlier definition. */
export function earlierDefinitionCount(
  candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>,
  keys: readonly string[],
  scope: RubricScope,
): number {
  return candidates.filter((c) => keys.some((key) => ratedUnderEarlierDefinition(c, key, scope))).length;
}

/**
 * The metrics the group offers: every metric of the agent's active scorecard, then a retired one only
 * when one of these candidates (the same set the counts read) has a counted rating for it, so a retired
 * metric is never offered with all-zero counts.
 */
export function offeredRubricMetrics(
  metrics: readonly RubricMetric[],
  candidates: ReadonlyArray<Pick<Candidate, 'rubric'>>,
  roleId: string,
): RubricMetric[] {
  const scope = rubricScopeOf(roleId, metrics);
  return metrics.filter((m) => !m.retired || candidates.some((c) => rubricRating(c, m.key, scope) !== null));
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

/**
 * True when the loaded rows carry the server's `rubric` (an older API or a failed read leaves it off
 * every row). An empty list has nothing to filter, so it does not count against the data.
 */
export function rowsCarryRubric(candidates: ReadonlyArray<{ rubric?: unknown }>): boolean {
  return candidates.every((c) => c.rubric !== undefined);
}
