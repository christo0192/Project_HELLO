/**
 * Structured Lexy bots: the scorecard contract and the verdict (design v3, sections 2.3, 6.2, 6.5).
 *
 * Pure: no I/O, no model, no switch. `applyScorecard` is shared by the after-call scorer (S7) and
 * the calibration preview (S4), so a preview equals what a real interview would get.
 *
 * Rated items. The main-interview topics a scorecard can rate are Competency topics, Open-ended
 * topics with requirements, and Yes/no criteria topics ("Also rate it"). `items` holds one entry per
 * such topic (criteria topics included, for their weight); `criteria` holds one entry per criteria
 * topic with its effect when not met. A criteria topic is rated when its `criteria` entry says
 * `rated` (its `items` entry only carries the weight); any other topic is rated when its `items`
 * entry says `rated`. Must-have checks are never in the scorecard: their rules are fixed (6.2.2).
 */
import { z } from 'zod';
import { SCORECARD_WEIGHT_TOTAL_BPS } from '../../scorecards/contracts.js';
import { weightedScoreToOverall } from '../../scorecards/domain.js';
import type { ScriptV1Value, TopicValue } from './script.js';

// The topic id rule of script.ts, repeated here so this module needs script.ts for types only
// (script.ts imports this module at run time; a value import back would be a cycle).
const TOPIC_ID_RE = /^t_[a-z0-9]{10}$/;

export const CRITERIA_EFFECTS = ['reject', 'at_most_borderline', 'no_effect'] as const;
export type CriteriaEffect = (typeof CRITERIA_EFFECTS)[number];

export const ScorecardItem = z.object({
  topic_id: z.string().regex(TOPIC_ID_RE),
  rated: z.boolean(),
  weight_bps: z.number().int().min(0).max(10000),
}).strict();

export const ScorecardCriteria = z.object({
  topic_id: z.string().regex(TOPIC_ID_RE),
  when_not_met: z.enum(CRITERIA_EFFECTS),
  rated: z.boolean(),
}).strict();

export const ScorecardV1 = z.object({
  schema: z.literal(1),
  weights_mode: z.enum(['equal', 'custom']),
  items: z.array(ScorecardItem).max(30),
  criteria: z.array(ScorecardCriteria).max(30),
  select_min: z.number().int().min(50).max(95),
  borderline_min: z.number().int().min(20).max(90),
  select_needs_coverage_pct: z.number().int().min(0).max(100),
  strong_no_caps_at_borderline: z.boolean(),
}).strict();

export type ScorecardV1Value = z.infer<typeof ScorecardV1>;
export type ScorecardItemValue = z.infer<typeof ScorecardItem>;
export type ScorecardCriteriaValue = z.infer<typeof ScorecardCriteria>;

/** Defaults of section 6.2.3. */
export const SCORECARD_DEFAULTS = {
  weights_mode: 'equal',
  criteria_effect: 'at_most_borderline',
  criteria_rated: false,
  select_min: 65,
  borderline_min: 45,
  select_needs_coverage_pct: 60,
  strong_no_caps_at_borderline: true,
} as const;

/** Borderline must sit at least this far below Select (2.3.2 `scorecard_thresholds`). */
export const THRESHOLD_GAP = 5;

/** Topic statuses the worker's ledger reports (LedgerV1, section 3.3). */
export const TOPIC_STATUSES = [
  'covered', 'partial', 'declined', 'unanswered', 'skipped_time', 'skipped_gate', 'not_reached', 'ended_early',
] as const;
export type TopicStatus = (typeof TOPIC_STATUSES)[number];

/** Statuses that are not the candidate's doing: they leave the floor's `eligible` (6.5 step 0). */
const SKIPPED: ReadonlySet<string> = new Set(['skipped_time', 'skipped_gate']);
/** Statuses that count as answered for the floor (6.5 step 0). */
const ANSWERED: ReadonlySet<string> = new Set(['covered', 'partial', 'declined']);

// ---------------------------------------------------------------------------------------------
// Rateable topics, defaults and keeping the draft in step with the script (2.3.1)
// ---------------------------------------------------------------------------------------------

export type RateableRole = 'item' | 'criteria';

export interface RateableTopic {
  topic_id: string;
  role: RateableRole;
  kind: TopicValue['kind'];
  title: string;
  section_id: string;
}

/**
 * The main-interview topics a scorecard can rate, in script order: Competency, Open-ended with
 * requirements (role `item`), and Yes/no criteria (role `criteria`).
 */
export function rateableTopics(script: ScriptV1Value): RateableTopic[] {
  const out: RateableTopic[] = [];
  for (const section of script.core.sections) {
    for (const topic of section.topics) {
      if (topic.kind === 'criteria') {
        out.push({ topic_id: topic.id, role: 'criteria', kind: topic.kind, title: topic.title, section_id: section.id });
      } else if (topic.kind === 'competency' || topic.requirements.trim() !== '') {
        out.push({ topic_id: topic.id, role: 'item', kind: topic.kind, title: topic.title, section_id: section.id });
      }
    }
  }
  return out;
}

/** `count` equal weights summing to 10000 bps; the first `10000 mod count` get one more. */
export function equalWeightsBps(count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(SCORECARD_WEIGHT_TOTAL_BPS / count);
  const extra = SCORECARD_WEIGHT_TOTAL_BPS - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < extra ? 1 : 0));
}

/** True for a topic that counts as rated under `scorecard` (see the header). */
function ratedFlags(scorecard: ScorecardV1Value): { rated: Set<string>; criteria: Map<string, ScorecardCriteriaValue> } {
  const criteria = new Map(scorecard.criteria.map((entry) => [entry.topic_id, entry]));
  const rated = new Set<string>();
  for (const item of scorecard.items) {
    if (!criteria.has(item.topic_id) && item.rated) rated.add(item.topic_id);
  }
  for (const entry of scorecard.criteria) {
    if (entry.rated) rated.add(entry.topic_id);
  }
  return { rated, criteria };
}

/** Rated topic ids in `items` order, then rated criteria topics missing from `items`. */
export function ratedTopicIds(scorecard: ScorecardV1Value): string[] {
  const { rated } = ratedFlags(scorecard);
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const item of scorecard.items) {
    if (rated.has(item.topic_id) && !seen.has(item.topic_id)) {
      ordered.push(item.topic_id);
      seen.add(item.topic_id);
    }
  }
  for (const entry of scorecard.criteria) {
    if (rated.has(entry.topic_id) && !seen.has(entry.topic_id)) {
      ordered.push(entry.topic_id);
      seen.add(entry.topic_id);
    }
  }
  return ordered;
}

function withEqualWeights(scorecard: ScorecardV1Value): ScorecardV1Value {
  const { rated } = ratedFlags(scorecard);
  const ratedItems = scorecard.items.filter((item) => rated.has(item.topic_id));
  const weights = equalWeightsBps(ratedItems.length);
  const byId = new Map(ratedItems.map((item, index) => [item.topic_id, weights[index] as number]));
  return {
    ...scorecard,
    items: scorecard.items.map((item) => ({ ...item, weight_bps: byId.get(item.topic_id) ?? 0 })),
  };
}

/**
 * Keep a draft scorecard in step with the script (2.3.1): one `items` entry per rateable topic in
 * script order (a new one is added as rated, weight 0 in custom mode), one `criteria` entry per
 * criteria topic (a new one gets the defaults), deleted topics dropped, a criteria topic's `items`
 * entry mirroring its `criteria.rated`, and equal weights recomputed in `equal` mode.
 */
export function syncScorecard(script: ScriptV1Value, scorecard: ScorecardV1Value): ScorecardV1Value {
  const topics = rateableTopics(script);
  const oldItems = new Map(scorecard.items.map((item) => [item.topic_id, item]));
  const oldCriteria = new Map(scorecard.criteria.map((entry) => [entry.topic_id, entry]));
  const criteria: ScorecardCriteriaValue[] = [];
  const items: ScorecardItemValue[] = [];
  for (const topic of topics) {
    const previous = oldItems.get(topic.topic_id);
    if (topic.role === 'criteria') {
      const entry = oldCriteria.get(topic.topic_id)
        ?? { topic_id: topic.topic_id, when_not_met: SCORECARD_DEFAULTS.criteria_effect, rated: SCORECARD_DEFAULTS.criteria_rated };
      criteria.push({ ...entry });
      items.push({ topic_id: topic.topic_id, rated: entry.rated, weight_bps: previous?.weight_bps ?? 0 });
    } else {
      items.push(previous ? { ...previous } : { topic_id: topic.topic_id, rated: true, weight_bps: 0 });
    }
  }
  const synced: ScorecardV1Value = { ...scorecard, items, criteria };
  return synced.weights_mode === 'equal' ? withEqualWeights(synced) : synced;
}

/** The default scorecard of a script (6.2.3): equal weights, criteria At most Borderline, not rated. */
export function defaultScorecard(script: ScriptV1Value): ScorecardV1Value {
  return syncScorecard(script, {
    schema: 1,
    weights_mode: SCORECARD_DEFAULTS.weights_mode,
    items: [],
    criteria: [],
    select_min: SCORECARD_DEFAULTS.select_min,
    borderline_min: SCORECARD_DEFAULTS.borderline_min,
    select_needs_coverage_pct: SCORECARD_DEFAULTS.select_needs_coverage_pct,
    strong_no_caps_at_borderline: SCORECARD_DEFAULTS.strong_no_caps_at_borderline,
  });
}

// ---------------------------------------------------------------------------------------------
// Publish rules for the scorecard (2.3.2)
// ---------------------------------------------------------------------------------------------

export interface ScorecardIssue {
  path: string;
  code: string;
}

/**
 * P2: at publish the scorecard must match the script (`scorecard_out_of_sync`, one issue per
 * offending entry or missing topic):
 * - `items`: no duplicate topic id; each entry is a rateable topic of the main interview (a
 *   Competency, an Open-ended topic with requirements, or a criteria topic); every Competency and
 *   Open-ended-with-requirements topic has an entry (a criteria topic's entry is optional: it only
 *   carries the weight);
 * - `criteria`: no duplicate topic id; each entry is a main-interview criteria topic; every such
 *   topic has an entry.
 */
export function scorecardSyncIssues(script: ScriptV1Value, scorecard: ScorecardV1Value): ScorecardIssue[] {
  const issues: ScorecardIssue[] = [];
  const topics = rateableTopics(script);
  const itemRole = new Set(topics.filter((topic) => topic.role === 'item').map((topic) => topic.topic_id));
  const criteriaRole = new Set(topics.filter((topic) => topic.role === 'criteria').map((topic) => topic.topic_id));
  const seenItems = new Set<string>();
  scorecard.items.forEach((item, i) => {
    const bad = seenItems.has(item.topic_id) || !(itemRole.has(item.topic_id) || criteriaRole.has(item.topic_id));
    if (bad) issues.push({ path: `scorecard.items[${i}]`, code: 'scorecard_out_of_sync' });
    seenItems.add(item.topic_id);
  });
  for (const id of itemRole) {
    if (!seenItems.has(id)) issues.push({ path: 'scorecard.items', code: 'scorecard_out_of_sync' });
  }
  const seenCriteria = new Set<string>();
  scorecard.criteria.forEach((entry, i) => {
    const bad = seenCriteria.has(entry.topic_id) || !criteriaRole.has(entry.topic_id);
    if (bad) issues.push({ path: `scorecard.criteria[${i}]`, code: 'scorecard_out_of_sync' });
    seenCriteria.add(entry.topic_id);
  });
  for (const id of criteriaRole) {
    if (!seenCriteria.has(id)) issues.push({ path: 'scorecard.criteria', code: 'scorecard_out_of_sync' });
  }
  return issues;
}

/**
 * The scorecard's publish errors (`scorecard_weights_total`, `scorecard_thresholds`,
 * `scorecard_nothing_rated`) and warnings (`no_select_possible`).
 */
export function scorecardPublishIssues(scorecard: ScorecardV1Value): { errors: ScorecardIssue[]; warnings: ScorecardIssue[] } {
  const errors: ScorecardIssue[] = [];
  const warnings: ScorecardIssue[] = [];
  const { rated, criteria } = ratedFlags(scorecard);
  const ratedIds = ratedTopicIds(scorecard);

  if (scorecard.weights_mode === 'custom' && ratedIds.length > 0) {
    const weights = new Map(scorecard.items.map((item) => [item.topic_id, item.weight_bps]));
    let total = 0;
    let anyZero = false;
    for (const id of ratedIds) {
      const weight = weights.get(id) ?? 0;
      if (weight <= 0) anyZero = true;
      total += weight;
    }
    if (anyZero || total !== SCORECARD_WEIGHT_TOTAL_BPS) errors.push({ path: 'scorecard.items', code: 'scorecard_weights_total' });
  }
  if (scorecard.borderline_min > scorecard.select_min - THRESHOLD_GAP) {
    errors.push({ path: 'scorecard.borderline_min', code: 'scorecard_thresholds' });
  }
  const anyEffect = scorecard.criteria.some((entry) => entry.when_not_met !== 'no_effect');
  if (rated.size === 0 && !anyEffect) errors.push({ path: 'scorecard.items', code: 'scorecard_nothing_rated' });
  if (ratedIds.length > 0 && ratedIds.every((id) => criteria.has(id))) {
    warnings.push({ path: 'scorecard.items', code: 'no_select_possible' });
  }
  return { errors, warnings };
}

// ---------------------------------------------------------------------------------------------
// The verdict (6.5, with the S2 review rulings V1 to V7)
// ---------------------------------------------------------------------------------------------

export type ScorecardVerdict = 'advance' | 'hold' | 'reject';

/** The after-call rating of one topic (the scorer's median and majority, 6.4). */
export interface TopicRating {
  topic_id: string;
  /** Used in reasons. */
  title?: string;
  /** Any finite number from 1 to 5 (medians such as 3.5 are normal); anything else is no level. */
  level?: number | null;
  /** Criteria topics: the majority reading. The only source of a criteria topic's value (V3). */
  criteria?: 'met' | 'not_met' | 'unclear' | null;
  /** `not_met` counts only when this is true: every good run said not met and a quote validated (M5). */
  confirmed?: boolean;
}

/** The subset of the worker's ledger (LedgerV1, 3.3) the verdict reads. */
export interface ScorecardLedger {
  topics: ReadonlyArray<{ topic_id: string; status: TopicStatus | string; block?: string }>;
  gate?: { status: 'not_run' | 'passed' | 'failed' | string; failed_topic_id?: string | null; confirmed?: boolean } | null;
  /** False: the candidate never reached a must-have check or the main interview (V4). */
  rated_part_reached?: boolean;
}

/** The after-call review of the must-have checks. */
export interface MustHaveReview {
  topic_id: string;
  title?: string;
  result: 'met' | 'not_met' | 'unclear';
  /** `not_met` counts only when this is true (M5, ruling Q7). */
  confirmed?: boolean;
}

export interface ScorecardGate {
  checks: ReadonlyArray<MustHaveReview>;
  /** G7.7f: the script's must-have topic ids; a check with no `met` or confirmed reading caps (V6). */
  must_have_topic_ids?: ReadonlyArray<string>;
}

/** Where reason texts take topic titles from (V7): the script, a map, or a plain record. */
export type ScorecardTitles = ScriptV1Value | ReadonlyMap<string, string> | Readonly<Record<string, string>>;

export type ScorecardReasonCode =
  | 'scorecard_invalid'
  | 'must_have_not_met'
  | 'gate_unconfirmed'
  | 'too_little_interview'
  | 'score'
  | 'criteria_reject'
  | 'criteria_cap'
  | 'coverage_cap'
  | 'strong_no_cap'
  | 'criteria_only_cap'
  | 'not_enough_rated';

export interface ScorecardReason {
  code: ScorecardReasonCode;
  text: string;
  topic_id?: string;
}

export interface ScorecardCoverage {
  /** Rated items in the scorecard. */
  rated: number;
  /** Rated items with a value (skipped topics never have one). */
  scored: number;
  /** Rated items not skipped by the clock or the gate (the floor). */
  eligible: number;
  /** Rated items answered: covered, partial or declined (the floor). */
  answered: number;
  /** floor(scored * 100 / rated); null when nothing is rated. */
  pct: number | null;
}

export interface ScorecardOutcome {
  /**
   * `verdict`: a recommendation. `too_little_interview`: cut short, no verdict, no overall, no
   * status effect. `no_result`: the scorecard could not be read (`scorecard_invalid`), no verdict.
   */
  outcome: 'verdict' | 'too_little_interview' | 'no_result';
  recommendation: ScorecardVerdict | null;
  /** 0..100, null when no rated item was scored. */
  overall: number | null;
  /** The weighted mean level m (1..5), 4 decimals; null when no rated item was scored. */
  weighted_score_5: number | null;
  coverage: ScorecardCoverage;
  reasons: ScorecardReason[];
}

const RANK: Record<ScorecardVerdict, number> = { reject: 0, hold: 1, advance: 2 };

function capAt(current: ScorecardVerdict, cap: ScorecardVerdict): ScorecardVerdict {
  return RANK[current] > RANK[cap] ? cap : current;
}

/** V1: any finite number from 1 to 5; anything else is no level. */
function validLevel(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 5 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** V2: an array of plain objects with a string `topic_id`; anything else is skipped. */
function topicRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is T => isRecord(row) && typeof row.topic_id === 'string');
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Titles from a script (every topic of every block), a Map or a plain record. */
function titleMap(source: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (source instanceof Map) {
    for (const [id, title] of source) if (typeof id === 'string' && typeof title === 'string') out.set(id, title);
    return out;
  }
  if (!isRecord(source)) return out;
  const blocks: unknown[] = [];
  if (isRecord(source.intro)) blocks.push(source.intro.topics);
  if (isRecord(source.qualifications)) blocks.push(source.qualifications.topics);
  if (isRecord(source.core) && Array.isArray(source.core.sections)) {
    for (const section of source.core.sections) if (isRecord(section)) blocks.push(section.topics);
  }
  if (isRecord(source.wrapup)) blocks.push(source.wrapup.topics);
  if (blocks.length > 0 || source.schema === 1) {
    for (const block of blocks) {
      if (!Array.isArray(block)) continue;
      for (const topic of block) {
        if (isRecord(topic) && typeof topic.id === 'string' && typeof topic.title === 'string') out.set(topic.id, topic.title);
      }
    }
    return out;
  }
  for (const [id, title] of Object.entries(source)) if (typeof title === 'string') out.set(id, title);
  return out;
}

// The verdict reads weights as any finite number of at least 0 (V2); everything else as ScorecardV1.
const ScorecardForVerdict = ScorecardV1.extend({
  items: z.array(ScorecardItem.extend({ weight_bps: z.number().min(0) }).strict()).max(30),
}).strict();

const EMPTY_COVERAGE: ScorecardCoverage = { rated: 0, scored: 0, eligible: 0, answered: 0, pct: null };

function noResult(code: ScorecardReasonCode, text: string): ScorecardOutcome {
  return {
    outcome: 'no_result', recommendation: null, overall: null, weighted_score_5: null,
    coverage: { ...EMPTY_COVERAGE }, reasons: [{ code, text }],
  };
}

/**
 * The verdict of one structured interview (6.5 with rulings V1 to V7). Pure and never throws.
 *
 * Input is normalised first (V2): `levels`, `ledger.topics` and `gate.checks` keep only plain
 * objects with a string `topic_id`; a scorecard that does not parse as `ScorecardV1` gives
 * `outcome: 'no_result'` with reason `scorecard_invalid`.
 *
 * Steps, in order:
 * 1. a must-have check the review confirmed as not met: Reject (`must_have_not_met`);
 * 2. the live gate failed (ledger `gate.status === 'failed'`): Borderline (`gate_unconfirmed`);
 * 3. the rated part was never reached (V4: `ledger.rated_part_reached === false`, or derived when
 *    absent): no verdict (`too_little_interview`);
 * 4. the cut-short floor: `eligible > 0 && answered * 2 < eligible`: no verdict;
 * 5. weighted mean m over rated items with a value (V1 non-integer levels kept; criteria topics
 *    valued only from `criteria`, V3: met 5, confirmed not met 1); custom weights all zero fall back
 *    to equal; `overall = round((m - 1) / 4 * 100)`;
 * 6. base: `overall >= select_min` Select, `>= borderline_min` Borderline, else Reject;
 * 7. rules after the base, in order: a confirmed not-met criteria topic set to Reject gives Reject
 *    (`criteria_reject`, always stated); set to At most Borderline caps (`criteria_cap`); coverage
 *    below the setting caps a Select at Borderline and lifts a Reject from the score alone to
 *    Borderline (V5, `coverage_cap`); a Strong no (level below 1.5 on a rated non-criteria topic)
 *    caps when on (`strong_no_cap`); every rated item a criteria topic caps (`criteria_only_cap`);
 *    a must-have check whose review reading is not `met` and not a confirmed `not_met` (unclear,
 *    unconfirmed, or no reading at all) caps (V6 with G7.5, `gate_unconfirmed`). The must-have ids
 *    are `gate.must_have_topic_ids` (G7.7f; missing means none) plus every reviewed check.
 *    A cap's reason is stored only when it changed the verdict (V5);
 * 8. nothing scored: Reject when a criteria Reject applies, else Borderline (`not_enough_rated`).
 *
 * Reasons name topics by title (V7: from `titles`, the rating, or the review), never by id.
 * Topics the ledger marks `skipped_time` / `skipped_gate` never contribute a value (Q17).
 */
export function applyScorecard(
  levels: ReadonlyArray<TopicRating>,
  ledger: ScorecardLedger | null | undefined,
  scorecard: ScorecardV1Value,
  gate: ScorecardGate | null | undefined,
  titles?: ScorecardTitles | null,
): ScorecardOutcome {
  try {
    return applyScorecardUnsafe(levels, ledger, scorecard, gate, titles);
  } catch {
    return noResult('scorecard_invalid', 'The scorecard could not be applied to this interview.');
  }
}

/** G7.7f: the must-have topic ids, from `gate.must_have_topic_ids`; missing means none. */
function mustHaveIdsFrom(gate: unknown): string[] {
  if (!isRecord(gate) || !Array.isArray(gate.must_have_topic_ids)) return [];
  return gate.must_have_topic_ids.filter((id): id is string => typeof id === 'string');
}

function applyScorecardUnsafe(
  levelsInput: unknown,
  ledgerInput: unknown,
  scorecardInput: unknown,
  gateInput: unknown,
  titlesInput: unknown,
): ScorecardOutcome {
  // V2: a weight that is not a finite number of at least 0 counts as 0; the rest must parse.
  const normalisedInput = isRecord(scorecardInput) && Array.isArray(scorecardInput.items)
    ? {
      ...scorecardInput,
      items: scorecardInput.items.map((item) => (isRecord(item)
        ? { ...item, weight_bps: typeof item.weight_bps === 'number' && Number.isFinite(item.weight_bps) && item.weight_bps >= 0 ? item.weight_bps : 0 }
        : item)),
    }
    : scorecardInput;
  const parsed = ScorecardForVerdict.safeParse(normalisedInput);
  if (!parsed.success) return noResult('scorecard_invalid', 'The scorecard could not be read, so there is no result.');
  const scorecard = parsed.data as ScorecardV1Value;

  const ratingsList = topicRows<TopicRating>(levelsInput);
  const ledger = isRecord(ledgerInput) ? ledgerInput : null;
  const ledgerTopics = topicRows<{ topic_id: string; status?: unknown; block?: unknown }>(ledger?.topics);
  const ledgerGate = ledger && isRecord(ledger.gate) ? ledger.gate : null;
  const checks = topicRows<MustHaveReview>(isRecord(gateInput) ? gateInput.checks : undefined);
  const titleSource = titleMap(titlesInput);

  const reasons: ScorecardReason[] = [];
  const ratings = new Map<string, TopicRating>();
  for (const rating of ratingsList) if (!ratings.has(rating.topic_id)) ratings.set(rating.topic_id, rating);
  const statuses = new Map<string, string>();
  for (const topic of ledgerTopics) {
    if (typeof topic.status === 'string' && !statuses.has(topic.topic_id)) statuses.set(topic.topic_id, topic.status);
  }
  const checkTitles = new Map<string, string>();
  for (const check of checks) {
    const title = stringOrUndefined(check.title);
    if (title) checkTitles.set(check.topic_id, title);
  }
  const titleOf = (id: string, generic: string): string =>
    stringOrUndefined(titleSource.get(id)) ?? stringOrUndefined(ratings.get(id)?.title) ?? checkTitles.get(id) ?? generic;

  const { criteria } = ratedFlags(scorecard);
  const ratedIds = ratedTopicIds(scorecard);
  const isSkipped = (id: string) => SKIPPED.has(statuses.get(id) ?? '');

  /** The value a rated topic contributes, or null (V1, V3). */
  const valueOf = (id: string): number | null => {
    if (isSkipped(id)) return null;
    const rating = ratings.get(id);
    if (!rating) return null;
    if (criteria.has(id)) {
      if (rating.criteria === 'met') return 5;
      if (rating.criteria === 'not_met' && rating.confirmed === true) return 1;
      return null;
    }
    return validLevel(rating.level);
  };

  // Coverage and the floor's counts.
  let scored = 0;
  let eligible = 0;
  let answered = 0;
  for (const id of ratedIds) {
    const value = valueOf(id);
    if (value !== null) scored += 1;
    const status = statuses.get(id);
    if (status !== undefined && SKIPPED.has(status)) continue;
    eligible += 1;
    if (status !== undefined ? ANSWERED.has(status) : value !== null) answered += 1;
  }
  const coverage: ScorecardCoverage = {
    rated: ratedIds.length,
    scored,
    eligible,
    answered,
    pct: ratedIds.length > 0 ? Math.floor((scored * 100) / ratedIds.length) : null,
  };
  const none = (outcome: ScorecardOutcome['outcome'], recommendation: ScorecardVerdict | null): ScorecardOutcome => ({
    outcome, recommendation, overall: null, weighted_score_5: null, coverage, reasons,
  });

  // Step 1: a must-have confirmed not met.
  const failedCheck = checks.find((check) => check.result === 'not_met' && check.confirmed === true);
  if (failedCheck) {
    reasons.push({
      code: 'must_have_not_met',
      text: `Did not meet: ${titleOf(failedCheck.topic_id, 'a must-have check')}`,
      topic_id: failedCheck.topic_id,
    });
    return none('verdict', 'reject');
  }

  // Step 2: the live gate failed and the review did not confirm it.
  if (ledgerGate?.status === 'failed') {
    const failedId = typeof ledgerGate.failed_topic_id === 'string' ? ledgerGate.failed_topic_id : null;
    reasons.push({
      code: 'gate_unconfirmed',
      text: 'The main interview was skipped after a must-have answer the review could not confirm. A person should decide.',
      ...(failedId ? { topic_id: failedId } : {}),
    });
    return none('verdict', 'hold');
  }

  // Step 3 (V4): the rated part was never reached.
  let ratedPartReached: boolean;
  if (ledger && typeof ledger.rated_part_reached === 'boolean') {
    ratedPartReached = ledger.rated_part_reached;
  } else if (ledger) {
    const scorecardIds = new Set([...scorecard.items.map((item) => item.topic_id), ...scorecard.criteria.map((entry) => entry.topic_id)]);
    ratedPartReached = ledgerTopics.some((topic) => {
      const block = typeof topic.block === 'string' ? topic.block : (scorecardIds.has(topic.topic_id) ? 'core' : null);
      const status = typeof topic.status === 'string' ? topic.status : 'not_reached';
      return (block === 'qualify' || block === 'core') && status !== 'not_reached' && !SKIPPED.has(status);
    });
  } else {
    // No ledger at all: reached when any rated topic has a value.
    ratedPartReached = scored > 0;
  }
  if (!ratedPartReached) {
    reasons.push({ code: 'too_little_interview', text: 'Cut short: not enough of the interview to rate' });
    return none('too_little_interview', null);
  }

  // Step 4: the cut-short floor.
  if (eligible > 0 && answered * 2 < eligible) {
    reasons.push({ code: 'too_little_interview', text: 'Cut short: not enough of the interview to rate' });
    return none('too_little_interview', null);
  }

  // Step 5: the weighted mean over rated items with a value.
  const weights = new Map(scorecard.items.map((item) => [item.topic_id, item.weight_bps]));
  const customTotal = ratedIds.reduce((sum, id) => sum + Math.max(0, weights.get(id) ?? 0), 0);
  const equal = scorecard.weights_mode === 'equal' || customTotal <= 0;
  let weightedSum = 0;
  let weightTotal = 0;
  let strongNo: string | null = null;
  for (const id of ratedIds) {
    const value = valueOf(id);
    if (value === null) continue;
    if (value < 1.5 && !criteria.has(id) && strongNo === null) strongNo = id;
    const weight = equal ? 1 : Math.max(0, weights.get(id) ?? 0);
    if (!(weight > 0)) continue;
    weightedSum += weight * value;
    weightTotal += weight;
  }
  const m = weightTotal > 0 ? Math.round((weightedSum / weightTotal) * 10_000) / 10_000 : null;
  const overall = m === null ? null : weightedScoreToOverall(Math.min(5, Math.max(1, m)), 5);

  // Criteria topics confirmed not met.
  let rejectFail: string | null = null;
  let capFail: string | null = null;
  for (const entry of scorecard.criteria) {
    if (isSkipped(entry.topic_id)) continue;
    const rating = ratings.get(entry.topic_id);
    if (rating?.criteria !== 'not_met' || rating.confirmed !== true) continue;
    if (entry.when_not_met === 'reject' && rejectFail === null) rejectFail = entry.topic_id;
    if (entry.when_not_met === 'at_most_borderline' && capFail === null) capFail = entry.topic_id;
  }
  // V6 as extended by G7.5 (M5): a must-have check whose review reading is not `met` and not a
  // confirmed `not_met` (unclear, unconfirmed not met, or no reading at all).
  const checkById = new Map<string, MustHaveReview>();
  for (const check of checks) if (!checkById.has(check.topic_id)) checkById.set(check.topic_id, check);
  const mustHaveIds = [...new Set([...mustHaveIdsFrom(gateInput), ...checkById.keys()])];
  const splitCheckId = mustHaveIds.find((id) => {
    const check = checkById.get(id);
    return !check || !(check.result === 'met' || (check.result === 'not_met' && check.confirmed === true));
  });
  const splitCheck = splitCheckId === undefined ? undefined : { topic_id: splitCheckId };

  if (overall === null) {
    // Step 8.
    if (rejectFail) {
      reasons.push({ code: 'criteria_reject', text: `Did not meet: ${titleOf(rejectFail, 'a yes/no criteria topic')}`, topic_id: rejectFail });
      return none('verdict', 'reject');
    }
    reasons.push({ code: 'not_enough_rated', text: 'Not enough rated answers' });
    return none('verdict', 'hold');
  }

  // Step 6: the base verdict.
  const base: ScorecardVerdict = overall >= scorecard.select_min
    ? 'advance'
    : overall >= scorecard.borderline_min ? 'hold' : 'reject';
  let verdict = base;
  reasons.push({
    code: 'score',
    text: `Score ${overall} of 100 (Select at ${scorecard.select_min}, Borderline at ${scorecard.borderline_min}).`,
  });

  // Step 7: rules after the base, in order. A cap's reason is stored only when it changed the verdict.
  if (rejectFail) {
    verdict = 'reject';
    reasons.push({ code: 'criteria_reject', text: `Did not meet: ${titleOf(rejectFail, 'a yes/no criteria topic')}`, topic_id: rejectFail });
  }
  const cap = (next: ScorecardVerdict, reason: ScorecardReason): void => {
    if (next !== verdict) {
      verdict = next;
      reasons.push(reason);
    }
  };
  if (capFail) {
    cap(capAt(verdict, 'hold'), {
      code: 'criteria_cap',
      text: `Did not meet: ${titleOf(capFail, 'a yes/no criteria topic')}. The result is at most Borderline.`,
      topic_id: capFail,
    });
  }
  if (scored * 100 < scorecard.select_needs_coverage_pct * ratedIds.length) {
    const counted = `${scored} of ${ratedIds.length} rated topics have a rating`;
    if (verdict === 'advance') {
      cap('hold', { code: 'coverage_cap', text: `${counted}, below the ${scorecard.select_needs_coverage_pct}% needed for Select.` });
    } else if (verdict === 'reject' && base === 'reject' && rejectFail === null) {
      // V5: a Reject from the score alone needs the coverage setting too.
      cap('hold', { code: 'coverage_cap', text: `${counted}, below the ${scorecard.select_needs_coverage_pct}% needed to Reject on the score alone.` });
    }
  }
  if (scorecard.strong_no_caps_at_borderline && strongNo !== null) {
    cap(capAt(verdict, 'hold'), {
      code: 'strong_no_cap',
      text: `Strong no on ${titleOf(strongNo, 'a rated topic')}. The result is at most Borderline.`,
      topic_id: strongNo,
    });
  }
  if (ratedIds.length > 0 && ratedIds.every((id) => criteria.has(id))) {
    cap(capAt(verdict, 'hold'), {
      code: 'criteria_only_cap',
      text: 'Every rated topic is a yes/no check, so the result is at most Borderline.',
    });
  }
  if (splitCheck) {
    cap(capAt(verdict, 'hold'), {
      code: 'gate_unconfirmed',
      text: `The review could not confirm that ${titleOf(splitCheck.topic_id, 'a must-have check')} was met. A person should decide.`,
      topic_id: splitCheck.topic_id,
    });
  }

  return { outcome: 'verdict', recommendation: verdict, overall, weighted_score_5: m, coverage, reasons };
}
