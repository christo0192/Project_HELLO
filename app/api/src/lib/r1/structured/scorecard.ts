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
// The verdict (6.5)
// ---------------------------------------------------------------------------------------------

export type ScorecardVerdict = 'advance' | 'hold' | 'reject';

/** The after-call rating of one topic (the scorer's median and majority, 6.4). */
export interface TopicRating {
  topic_id: string;
  /** Used in reasons; the topic id is used when absent. */
  title?: string;
  /** Level 1..5 (strong_no .. strong_yes); null or absent when not rated. */
  level?: number | null;
  /** Criteria topics: the majority reading. */
  criteria?: 'met' | 'not_met' | 'unclear' | null;
  /** `not_met` counts only when this is true: every good run said not met and a quote validated (M5). */
  confirmed?: boolean;
}

/** The subset of the worker's ledger (LedgerV1, 3.3) the verdict reads. */
export interface ScorecardLedger {
  topics: ReadonlyArray<{ topic_id: string; status: TopicStatus | string }>;
  gate?: { status: 'not_run' | 'passed' | 'failed' | string; failed_topic_id?: string | null; confirmed?: boolean } | null;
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
}

export type ScorecardReasonCode =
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
  /** Rated items with a level (skipped topics never have one). */
  scored: number;
  /** Rated items not skipped by the clock or the gate (the floor). */
  eligible: number;
  /** Rated items answered: covered, partial or declined (the floor). */
  answered: number;
  /** floor(scored * 100 / rated); null when nothing is rated. */
  pct: number | null;
}

export interface ScorecardOutcome {
  /** `too_little_interview`: cut short, no verdict, no overall, no status effect. */
  outcome: 'verdict' | 'too_little_interview';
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

function validLevel(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5 ? value : null;
}

/**
 * The verdict of one structured interview (6.5). Steps, in order:
 *
 * 1. a must-have check the review confirmed as not met: Reject;
 * 2. the live gate failed (ledger `gate.status === 'failed'`) and the review did not confirm it:
 *    Borderline;
 * 0. the cut-short floor: `eligible > 0 && answered < ceil(eligible / 2)` gives no verdict
 *    (`too_little_interview`); steps 1 and 2 are exempt;
 * 3. weighted mean m of rated items with a level (renormalised over them; equal mode weighs each
 *    1), `overall = weightedScoreToOverall(m, 5)`;
 * 4. base: `overall >= select_min` Select, `>= borderline_min` Borderline, else Reject;
 * 5. caps in order: confirmed not-met criteria with Reject; with At most Borderline; coverage below
 *    the setting; a Strong no (level 1 on a rated non-criteria topic) when the cap is on; every
 *    rated item a criteria topic (never Select, `criteria_only_cap`);
 * 6. nothing scored and nothing decided: Borderline, "Not enough rated answers", overall null.
 *
 * A topic the ledger marks `skipped_time` or `skipped_gate` never has its level used, so a skipped
 * topic can lower coverage only (ruling Q17). A `not_met` without `confirmed: true` is unclear (M5).
 */
export function applyScorecard(
  levels: ReadonlyArray<TopicRating>,
  ledger: ScorecardLedger | null | undefined,
  scorecard: ScorecardV1Value,
  gate: ScorecardGate | null | undefined,
): ScorecardOutcome {
  const reasons: ScorecardReason[] = [];
  const ratings = new Map(levels.map((rating) => [rating.topic_id, rating]));
  const statuses = new Map((ledger?.topics ?? []).map((topic) => [topic.topic_id, topic.status as string]));
  const titleOf = (id: string, fallback?: string): string => fallback ?? ratings.get(id)?.title ?? id;

  const { criteria } = ratedFlags(scorecard);
  const ratedIds = ratedTopicIds(scorecard);
  const isSkipped = (id: string) => SKIPPED.has(statuses.get(id) ?? '');

  /** The level a rated topic contributes, or null. */
  const levelOf = (id: string): number | null => {
    if (isSkipped(id)) return null;
    const rating = ratings.get(id);
    if (!rating) return null;
    if (criteria.has(id) && rating.criteria !== undefined && rating.criteria !== null) {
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
    const level = levelOf(id);
    if (level !== null) scored += 1;
    const status = statuses.get(id);
    if (status !== undefined && SKIPPED.has(status)) continue;
    eligible += 1;
    if (status !== undefined ? ANSWERED.has(status) : level !== null) answered += 1;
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
  const failedCheck = (gate?.checks ?? []).find((check) => check.result === 'not_met' && check.confirmed === true);
  if (failedCheck) {
    reasons.push({
      code: 'must_have_not_met',
      text: `Did not meet: ${titleOf(failedCheck.topic_id, failedCheck.title)}`,
      topic_id: failedCheck.topic_id,
    });
    return none('verdict', 'reject');
  }

  // Step 2: the live gate failed and the review did not confirm it.
  if (ledger?.gate?.status === 'failed') {
    reasons.push({
      code: 'gate_unconfirmed',
      text: 'The main interview was skipped after a must-have answer the review could not confirm. A person should decide.',
      ...(ledger.gate.failed_topic_id ? { topic_id: ledger.gate.failed_topic_id } : {}),
    });
    return none('verdict', 'hold');
  }

  // Step 0: the cut-short floor.
  if (eligible > 0 && answered * 2 < eligible) {
    reasons.push({ code: 'too_little_interview', text: 'Cut short: not enough of the interview to rate' });
    return none('too_little_interview', null);
  }

  // Step 3: the weighted mean over rated items with a level.
  const weights = new Map(scorecard.items.map((item) => [item.topic_id, item.weight_bps]));
  let weightedSum = 0;
  let weightTotal = 0;
  let strongNo: string | null = null;
  for (const id of ratedIds) {
    const level = levelOf(id);
    if (level === null) continue;
    const weight = scorecard.weights_mode === 'equal' ? 1 : (weights.get(id) ?? 0);
    if (level === 1 && !criteria.has(id) && strongNo === null) strongNo = id;
    if (weight <= 0) continue;
    weightedSum += weight * level;
    weightTotal += weight;
  }
  const m = weightTotal > 0 ? Math.round((weightedSum / weightTotal) * 10_000) / 10_000 : null;
  const overall = weightedScoreToOverall(m, 5);

  // Step 5a/5b inputs: criteria topics confirmed not met.
  const criteriaFails: Array<{ id: string; effect: CriteriaEffect }> = [];
  for (const entry of scorecard.criteria) {
    if (isSkipped(entry.topic_id)) continue;
    const rating = ratings.get(entry.topic_id);
    if (rating?.criteria === 'not_met' && rating.confirmed === true) {
      criteriaFails.push({ id: entry.topic_id, effect: entry.when_not_met });
    }
  }
  const rejectFail = criteriaFails.find((fail) => fail.effect === 'reject');
  const capFail = criteriaFails.find((fail) => fail.effect === 'at_most_borderline');

  if (overall === null) {
    // Step 6, unless a criteria Reject decides.
    if (rejectFail) {
      reasons.push({ code: 'criteria_reject', text: `Did not meet: ${titleOf(rejectFail.id)}`, topic_id: rejectFail.id });
      return none('verdict', 'reject');
    }
    if (capFail) {
      reasons.push({ code: 'criteria_cap', text: `Did not meet: ${titleOf(capFail.id)}. The result is at most Borderline.`, topic_id: capFail.id });
    }
    reasons.push({ code: 'not_enough_rated', text: 'Not enough rated answers' });
    return none('verdict', 'hold');
  }

  // Step 4: the base verdict.
  let verdict: ScorecardVerdict = overall >= scorecard.select_min
    ? 'advance'
    : overall >= scorecard.borderline_min ? 'hold' : 'reject';
  reasons.push({
    code: 'score',
    text: `Score ${overall} of 100 (Select at ${scorecard.select_min}, Borderline at ${scorecard.borderline_min}).`,
  });

  // Step 5: caps, in order.
  if (rejectFail) {
    verdict = 'reject';
    reasons.push({ code: 'criteria_reject', text: `Did not meet: ${titleOf(rejectFail.id)}`, topic_id: rejectFail.id });
  }
  if (capFail) {
    verdict = capAt(verdict, 'hold');
    reasons.push({ code: 'criteria_cap', text: `Did not meet: ${titleOf(capFail.id)}. The result is at most Borderline.`, topic_id: capFail.id });
  }
  if (scored * 100 < scorecard.select_needs_coverage_pct * ratedIds.length) {
    verdict = capAt(verdict, 'hold');
    reasons.push({
      code: 'coverage_cap',
      text: `${scored} of ${ratedIds.length} rated topics were answered; Select needs at least ${scorecard.select_needs_coverage_pct}%.`,
    });
  }
  if (scorecard.strong_no_caps_at_borderline && strongNo !== null) {
    verdict = capAt(verdict, 'hold');
    reasons.push({ code: 'strong_no_cap', text: `Strong no on ${titleOf(strongNo)}. The result is at most Borderline.`, topic_id: strongNo });
  }
  // A bot whose rated items are all yes/no criteria never gives Select (1.1, 10.3,
  // `no_select_possible`): the best it can give is Borderline.
  if (verdict === 'advance' && ratedIds.length > 0 && ratedIds.every((id) => criteria.has(id))) {
    verdict = 'hold';
    reasons.push({
      code: 'criteria_only_cap',
      text: 'Every rated topic is a yes/no check, so the result is at most Borderline.',
    });
  }

  return { outcome: 'verdict', recommendation: verdict, overall, weighted_score_5: m, coverage, reasons };
}
