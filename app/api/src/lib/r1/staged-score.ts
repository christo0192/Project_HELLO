/**
 * M037 S06: the second, explicitly uncalibrated staged score (design section 7, "A cheap, explicit
 * second score"). Owner decisions (AUTHORITATIVE): the new score is shown next to the current one
 * until real advisors calibrate it: "yes"; calibration: "yes but not now. i will use them to test
 * after we get this to production"; balance: "better report also a better conversation i need a
 * balance".
 *
 * Deterministic and pure: no model call, no fourth scoring run, no active scorecard, no threshold.
 * It never affects the recommendation, the round status, the Meet feedback or the current score
 * (`calibrated: false`, `affects_decision: false`). Its only inputs are the validated call-map
 * summaries and the worker's versioned `score_evidence`, each reference checked against this
 * attempt's RAW candidate rows. No enrolment outcome, learner yes, old grade, candidate name or
 * red-flag count earns or loses a point. Unknown is null, never a zero; a zero needs an observed
 * absence after a fair opportunity. Stored as `assessments.raw.r1.staged_score` (ids and counts only).
 */

import {
  R1_FACT_IDS, R1_SCORE_READER_VERSIONS, R1_STAGED_FAMILIES, type R1CallMap, type R1CallMapScoreEvidence,
  type R1ParsedCallMap, type R1RawEvidenceTurn,
} from './call-map.js';

export const R1_STAGED_SCORE_VERSION = 'm037-v1';

export interface R1StagedScoreComponent {
  readonly earned: number | null;
  readonly max: number;
  readonly evidence_turn_indices: readonly number[];
}

export interface R1StagedScore {
  readonly version: typeof R1_STAGED_SCORE_VERSION;
  readonly status: 'complete' | 'insufficient_evidence' | 'unavailable';
  /** Rounded sum, 0..100, only when every component and all four answers are known. */
  readonly overall: number | null;
  readonly components: {
    readonly discovery: R1StagedScoreComponent;
    readonly objection_fit: R1StagedScoreComponent;
    readonly pricing_fit: R1StagedScoreComponent;
    readonly next_step: R1StagedScoreComponent;
  };
  readonly coverage: { readonly facts: number; readonly answers: number };
  readonly calibrated: false;
  readonly affects_decision: false;
  readonly reason_codes: readonly string[];
}

const MAX = { discovery: 25, objection_fit: 40, pricing_fit: 20, next_step: 15 } as const;
// Asked after a cue: strength 0 means after the objection's own surface/test only (one cue).
const DISCOVERY_BY_STRENGTH: Record<number, number> = { 0: 0.75, 1: 0.75, 2: 0.5, 3: 0.25 };
const FIT_CREDIT: Record<string, number | null> = { tailored: 1, generic: 0.25, not_answered: 0, unknown: null };

const round2 = (n: number) => Math.round(n * 100) / 100;

function empty(reason: string): R1StagedScore {
  const none = (max: number): R1StagedScoreComponent => ({ earned: null, max, evidence_turn_indices: [] });
  return {
    version: R1_STAGED_SCORE_VERSION, status: 'unavailable', overall: null,
    components: {
      discovery: none(MAX.discovery), objection_fit: none(MAX.objection_fit),
      pricing_fit: none(MAX.pricing_fit), next_step: none(MAX.next_step),
    },
    coverage: { facts: 0, answers: 0 }, calibrated: false, affects_decision: false, reason_codes: [reason],
  };
}

/** Sum the known parts (each part's weight times its credit); null when no part is known. */
function component(parts: ReadonlyArray<{ credit: number | null; weight: number; turns: readonly number[] }>,
  max: number): R1StagedScoreComponent & { known: number } {
  const known = parts.filter(part => part.credit !== null);
  const turns = [...new Set(known.flatMap(part => part.turns))].sort((a, b) => a - b).slice(0, 16);
  return {
    earned: known.length === 0 ? null : round2(known.reduce((sum, part) => sum + part.weight * (part.credit as number), 0)),
    max, evidence_turn_indices: turns, known: known.length,
  };
}

export function computeStagedScore(parsed: R1ParsedCallMap | null, turns: readonly R1RawEvidenceTurn[],
  sessionId: string): R1StagedScore {
  if (!parsed || parsed.mode !== 'staged_v1') return empty('staged_map_missing');
  if (parsed.status === 'invalid') return empty('staged_map_invalid');
  const map: R1CallMap | null = parsed.map;
  if (!map || !map.fact_summary || !map.objection_summary || !map.score_evidence || !map.enrolment) {
    return empty('staged_map_missing');
  }
  if (map.truncated) return empty('staged_map_truncated');

  const reasons = new Set<string>();
  const counts = new Map<number, number>();
  const speakerOf = new Map<number, R1RawEvidenceTurn>();
  for (const turn of turns) {
    if (turn.session_id !== sessionId) continue;
    counts.set(turn.turn_index, (counts.get(turn.turn_index) ?? 0) + 1);
    speakerOf.set(turn.turn_index, turn);
  }
  const candidateTurn = (index: number | null): boolean => index !== null && counts.get(index) === 1
    && speakerOf.get(index)?.speaker === 'candidate' && speakerOf.get(index)?.phase === 'roleplay';
  const verified = (index: number | null): number | null => {
    if (index === null) return null;
    if (candidateTurn(index)) return index;
    reasons.add('reference_invalid');
    return null;
  };

  // Discovery across the call, 25: four facts, 6.25 each.
  const discovery = component(R1_FACT_IDS.map((factId) => {
    const fact = map.fact_summary!.find(row => row.fact_id === factId)!;
    let credit: number | null = null;
    let probe: number | null = null;
    if (fact.discovery_source === 'volunteered') credit = 0;
    else if (fact.discovery_source !== 'not_reached') {
      probe = verified(fact.first_probe_turn_index);
      if (probe !== null) {
        credit = fact.discovery_source === 'unprompted' ? 1
          : fact.discovery_source === 'after_reveal' ? 0.25
            : DISCOVERY_BY_STRENGTH[fact.max_hint_strength] ?? null;
      }
    }
    return { credit, weight: MAX.discovery / 4, turns: probe === null ? [] : [probe] };
  }), MAX.discovery);

  // Objection fit, 40: four families, 10 each; the final (repaired) answer counts.
  const objection = component(R1_STAGED_FAMILIES.map(({ family_id }) => {
    const row = map.objection_summary!.find(item => item.family_id === family_id)!;
    let credit = FIT_CREDIT[row.fit] ?? null;
    let answer: number | null = null;
    if (credit !== null) {
      answer = verified(row.answer_turn_index);
      // Only a reply after the audible surface answers the objection.
      if (answer !== null && (row.surface_turn_index === null || answer <= row.surface_turn_index)) {
        reasons.add('reference_invalid');
        answer = null;
      }
      if (answer === null) credit = null;
    }
    return { credit, weight: MAX.objection_fit / 4, turns: answer === null ? [] : [answer] };
  }), MAX.objection_fit);

  // One worker reader scores one map: evidence from two reader versions is not comparable, so none counts.
  const readers = new Set(Object.values(map.score_evidence).map(item => item.reader_version));
  if (readers.size > 1) reasons.add('reader_version_mixed');
  const evidence = (item: R1CallMapScoreEvidence | undefined): { credit: number | null; turns: number[] } => {
    if (!item) return { credit: null, turns: [] };
    if (!R1_SCORE_READER_VERSIONS.includes(item.reader_version)) {
      reasons.add('reader_version_unsupported');
      return { credit: null, turns: [] };
    }
    if (readers.size > 1) return { credit: null, turns: [] };
    if (item.status === 'absent') return { credit: 0, turns: [] };
    if (item.status !== 'met') return { credit: null, turns: [] };
    const good = item.turn_indices.map(verified).filter((index): index is number => index !== null);
    return good.length > 0 ? { credit: 1, turns: good } : { credit: null, turns: [] };
  };
  const se = map.score_evidence;

  // Pricing fit, 20: linking a disclosed funding fact to the path; checking feasibility.
  const path = evidence(se.pricing_path);
  const feasibility = evidence(se.pricing_feasibility);
  const pricing = component([
    { ...path, weight: 10 }, { ...feasibility, weight: 10 },
  ], MAX.pricing_fit);

  // Next step, 15: the candidate's own enrolment ask, a concrete follow-through, her decision constraint.
  // A yes from the learner earns nothing by itself.
  const decisionStage = map.objection_summary.find(row => row.family_id === 'F4')!;
  const fair = map.moves?.find(move => move.move_id === 'F4-PUSH')?.response_turn_index ?? null;
  const askIndex = verified(map.enrolment.ask_turn_index);
  const ask = askIndex !== null ? { credit: 1, turns: [askIndex] }
    : map.enrolment.ask_turn_index === null && fair !== null && decisionStage.surface_turn_index !== null
      ? { credit: 0, turns: [] } : { credit: null, turns: [] };
  const next = component([
    { ...ask, weight: 5 }, { ...evidence(se.follow_through), weight: 5 },
    { ...evidence(se.decision_constraint), weight: 5 },
  ], MAX.next_step);

  const coverage = { facts: discovery.known, answers: objection.known };
  const strip = (part: R1StagedScoreComponent): R1StagedScoreComponent => ({
    earned: part.earned, max: part.max, evidence_turn_indices: part.evidence_turn_indices,
  });
  if (!map.complete) reasons.add('staged_map_incomplete');
  if (coverage.facts < 4) reasons.add('discovery_incomplete');
  if (coverage.answers < 4) reasons.add('answers_incomplete');
  if (pricing.known < 2) reasons.add('pricing_incomplete');
  if (next.known < 3) reasons.add('next_step_incomplete');
  const known = map.complete && coverage.facts === 4 && coverage.answers === 4 && pricing.known === 2 && next.known === 3;
  const parts = [discovery, objection, pricing, next];
  return {
    version: R1_STAGED_SCORE_VERSION,
    status: known ? 'complete' : 'insufficient_evidence',
    overall: known ? Math.round(parts.reduce((sum, part) => sum + (part.earned as number), 0)) : null,
    components: {
      discovery: strip(discovery), objection_fit: strip(objection), pricing_fit: strip(pricing), next_step: strip(next),
    },
    coverage,
    calibrated: false,
    affects_decision: false,
    reason_codes: [...reasons].sort(),
  };
}

/**
 * Staged administration failures (`evaluateStagedAdministration` codes) that remove opportunities or
 * evidence: a stage never entered, a scripted move never delivered, the learner raising price before the
 * pricing stage, a fact told without its authorized reveal, a reference to the wrong transcript row, or
 * stages out of order. A late (slipped) move is still a delivered opportunity and is not listed.
 */
export const R1_STAGED_SCORE_ADMINISTRATION_CODES: readonly string[] = [
  'stage_missing', 'stage_delivery_missing', 'stage_order', 'learner_price_before_pricing',
  'unauthorized_fact_reveal', 'staged_turn_reference_invalid',
];
const blocksScore = (code: string): boolean => R1_STAGED_SCORE_ADMINISTRATION_CODES
  .some(blocking => code === blocking || code.startsWith(`${blocking}:`));

/**
 * When the role-play was not administered as designed, the second score keeps its known components but
 * has no total: `insufficient_evidence`, overall null, reason `administration_failed`. Any other gate
 * code (legacy checks, slips, scoring runs) leaves it as computed; an unavailable score stays unavailable.
 */
export function withStagedAdministration(score: R1StagedScore, gateFailures: readonly string[]): R1StagedScore {
  if (score.status === 'unavailable' || !gateFailures.some(blocksScore)) return score;
  return {
    ...score,
    status: 'insufficient_evidence',
    overall: null,
    reason_codes: [...new Set([...score.reason_codes, 'administration_failed'])].sort(),
  };
}

/**
 * Never fails the current assessment: any error yields `unavailable`. `gateFailures` are this attempt's
 * administration gate codes (`evaluateR1Gate(...).failures`); see `withStagedAdministration`.
 */
export function computeStagedScoreSafely(parsed: R1ParsedCallMap | null, turns: readonly R1RawEvidenceTurn[],
  sessionId: string, gateFailures: readonly string[] = []): R1StagedScore {
  try {
    return withStagedAdministration(computeStagedScore(parsed, turns, sessionId), gateFailures);
  } catch {
    return empty('staged_score_failed');
  }
}
