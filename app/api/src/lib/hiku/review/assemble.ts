/**
 * Ask Hiku's own review (M047 S3): from the reviewer's parsed output to everything a review row holds. Pure.
 *
 * The later slice's job loads the data, builds the packet (packet.ts), calls the model, parses its reply
 * (schema.ts) and then calls `assembleReview`: it checks the keys, verifies every quote, works out the verdict,
 * the confidence and the agreement by rule, and returns the stored shape (limits.ts keeps it inside the
 * database's size checks at store time). `assembleCannotJudge` does the same for a review that stops before
 * any model work (no transcript, not a phone screening, too little speech).
 */

import { computeConfidence, cannotJudgeBasis, mustSayCannotJudge, type CannotJudgeBefore, type Confidence, type ConfidenceBasis, type DecisiveItem } from './confidence.js';
import type { Criterion } from './criteria.js';
import type { StoredMetric } from './limits.js';
import type { BuiltPacket } from './packet.js';
import type { ReviewerOutput } from './schema.js';
import { sliceCodePoints } from './text.js';
import { agreementWith, verdictFromLevels, type Agreement, type HikuVerdict } from './verdict.js';
import { checkKeys, verifyReview, type KeyCheckCode, type QuoteDropReason } from './verify.js';
import { cleanText } from '../pg-limits.js';
import type { NewReviewCriterion } from './store.js';

export interface AssembledReview {
  verdict: HikuVerdict;
  agreement: Agreement;
  /** The metrics whose difference carried an override (empty unless more_positive or more_negative). */
  overrideMetrics: string[];
  confidence: Confidence;
  confidenceBasis: ConfidenceBasis;
  scorerRecommendation: 'advance' | 'hold' | 'reject' | null;
  metrics: StoredMetric[];
  criteria: NewReviewCriterion[];
  criteriaSeen: string[];
  summary: string;
  quotesDropped: number;
  droppedByReason: Partial<Record<QuoteDropReason, number>>;
  injectionSeen: boolean;
  /** Why the verdict is cannot_judge, or null. A fixed code, never model text. */
  cannotJudge: string | null;
}

export type AssembleResult = { ok: true; review: AssembledReview } | { ok: false; code: KeyCheckCode | 'criteria_mismatch' };

const clean = (text: string, max: number): string => sliceCodePoints(cleanText(text), max);

const criteriaMatchPacket = (packet: BuiltPacket, asked: readonly Criterion[]): boolean =>
  asked.length === packet.criterionKeys.length && asked.every((c) => packet.criterionKeys.includes(c.key));

/** The three-step floor of a criterion's own confidence: the review's, lowered by how many quotes back it. */
function criterionConfidence(result: string, verifiedQuotes: number, review: Confidence): Confidence {
  if (result !== 'meets' && result !== 'does_not_meet') return 'low';
  if (verifiedQuotes >= 2) return review;
  if (verifiedQuotes === 1) return review === 'high' ? 'medium' : review;
  return 'low';
}

/**
 * Everything the review row holds, from a reviewer output that already parsed. `criteriaAsked` must be the
 * criteria the packet was built with (the union with what the candidate's current review already carries).
 */
export function assembleReview(packet: BuiltPacket, output: ReviewerOutput, criteriaAsked: readonly Criterion[]): AssembleResult {
  if (!criteriaMatchPacket(packet, criteriaAsked)) return { ok: false, code: 'criteria_mismatch' };
  const keys = checkKeys(output, { metricKeys: packet.metricKeys, criterionKeys: packet.criterionKeys });
  if (!keys.ok) return { ok: false, code: keys.code };

  const verified = verifyReview(output, packet.shownTurns, packet.criterionKeys);
  const injectionSeen = output.injection_seen || packet.injection.suspected;
  const byKey = new Map(verified.metrics.map((m) => [m.key, m]));

  // The verdict from Hiku's own levels, with the scorecard's weights and formula.
  let verdict: HikuVerdict;
  let cannotJudge: string | null = null;
  if (output.cannot_judge !== null) {
    verdict = 'cannot_judge';
    cannotJudge = `reviewer:${output.cannot_judge}`;
  } else {
    const v = verdictFromLevels(packet.scorecardMetrics, verified.metrics.map((m) => ({ key: m.key, level: m.level, finding: m.finding })));
    if (v.ok) verdict = v.verdict;
    else {
      verdict = 'cannot_judge';
      cannotJudge = `server:${v.code}`;
    }
  }

  const ordered = [...packet.scorecardMetrics].sort((a, b) => a.displayOrder - b.displayOrder);
  const metrics: StoredMetric[] = ordered.map((m) => {
    const v = byKey.get(m.key);
    return {
      key: m.key,
      name: clean(m.name, 100),
      weight_bps: m.weightBps,
      level: v?.level ?? null,
      scorer_level: packet.scorer.levels[m.key] ?? null,
      finding: v ? clean(v.finding, 400) : '',
      evidence: (v?.evidence ?? []).map((e) => ({ turn: e.turn, quote: clean(e.quote, 120) })),
      quotes_dropped: v?.quotesDropped ?? 0,
    };
  });

  // Confidence, from rules only.
  const decisive: DecisiveItem[] = [
    ...verified.criteria.map((c) => ({ id: `criterion:${c.key}`, verifiedQuotes: c.evidence.length })),
    ...metrics
      .filter((m) => m.level !== null && m.scorer_level !== null && m.level !== m.scorer_level)
      .map((m) => ({ id: `metric:${m.key}`, verifiedQuotes: m.evidence.length })),
  ];
  const confidenceInput = {
    sessionCompleted: packet.session.completed,
    evidenceAnswered: packet.scorer.evidenceAnswered,
    evidencePlanned: packet.scorer.evidencePlanned,
    substantiveCandidateTurns: packet.stats.substantiveCandidateTurns,
    transcriptCut: packet.stats.transcriptCut,
    scorerPartial: packet.scorer.partial,
    scorerStatus: packet.scorer.status,
  };
  const conf = verdict === 'cannot_judge'
    ? cannotJudgeBasis(cannotJudge ?? 'unknown', confidenceInput)
    : computeConfidence({ ...confidenceInput, decisive, quotesKept: verified.quotesKept, quotesDropped: verified.quotesDropped });

  const agreement = agreementWith({
    verdict,
    scorerRecommendation: packet.scorer.recommendation,
    confidence: conf.confidence,
    metrics: metrics.map((m) => ({ key: m.key, level: m.level, scorerLevel: m.scorer_level, verifiedQuotes: m.evidence.length })),
  });

  const labels = new Map(criteriaAsked.map((c) => [c.key, c.label]));
  const criteria: NewReviewCriterion[] = verified.criteria.map((c) => ({
    key: c.key,
    label: clean(labels.get(c.key) ?? '', 120),
    result: c.result,
    finding: clean(c.finding, 300),
    evidence: c.evidence.map((e) => ({ turn: e.turn, quote: clean(e.quote, 120) })),
    confidence: verdict === 'cannot_judge' ? 'low' : criterionConfidence(c.result, c.evidence.length, conf.confidence),
  }));

  return {
    ok: true,
    review: {
      verdict,
      agreement: agreement.agreement,
      overrideMetrics: agreement.overrideMetrics,
      confidence: conf.confidence,
      confidenceBasis: conf.basis,
      scorerRecommendation: packet.scorer.recommendation,
      metrics,
      criteria,
      criteriaSeen: criteria.map((c) => c.key),
      summary: clean(output.summary, 600),
      quotesDropped: verified.quotesDropped,
      droppedByReason: verified.droppedByReason,
      injectionSeen,
      cannotJudge,
    },
  };
}

/** The fixed wording of a "cannot judge" that never reached the model (no model text in it). */
export const CANNOT_JUDGE_TEXT: Readonly<Record<CannotJudgeBefore, string>> = Object.freeze({
  no_transcript: 'There is no transcript of the call, so Hiku cannot judge it.',
  not_phone: 'Only phone screenings are reviewed for now, so Hiku cannot judge this one.',
  too_little_speech: 'The candidate gave fewer than three real answers, so Hiku cannot judge the call.',
});

/**
 * The review row for a call Hiku must say "cannot judge" about without asking the model: the verdict, low
 * confidence with the reason in its basis, the scorer's levels beside no level of Hiku's, and every criterion
 * unclear. Null when the packet holds enough to go on (the model may be asked).
 */
export function assembleCannotJudge(packet: BuiltPacket, criteriaAsked: readonly Criterion[]): { review: AssembledReview; reason: CannotJudgeBefore } | null {
  const reason = mustSayCannotJudge({ hasTranscript: packet.stats.hasTranscript, channel: packet.session.channel, substantiveCandidateTurns: packet.stats.substantiveCandidateTurns });
  if (reason === null) return null;
  const labels = new Map(criteriaAsked.map((c) => [c.key, c.label]));
  const ordered = [...packet.scorecardMetrics].sort((a, b) => a.displayOrder - b.displayOrder);
  const conf = cannotJudgeBasis(`precheck:${reason}`, {
    sessionCompleted: packet.session.completed,
    evidenceAnswered: packet.scorer.evidenceAnswered,
    evidencePlanned: packet.scorer.evidencePlanned,
    substantiveCandidateTurns: packet.stats.substantiveCandidateTurns,
    transcriptCut: packet.stats.transcriptCut,
    scorerPartial: packet.scorer.partial,
    scorerStatus: packet.scorer.status,
  });
  return {
    reason,
    review: {
      verdict: 'cannot_judge',
      agreement: 'not_comparable',
      overrideMetrics: [],
      confidence: 'low',
      confidenceBasis: conf.basis,
      scorerRecommendation: packet.scorer.recommendation,
      metrics: ordered.map((m) => ({ key: m.key, name: clean(m.name, 100), weight_bps: m.weightBps, level: null, scorer_level: packet.scorer.levels[m.key] ?? null, finding: '', evidence: [], quotes_dropped: 0 })),
      criteria: packet.criterionKeys.map((key) => ({ key, label: clean(labels.get(key) ?? '', 120), result: 'unclear' as const, finding: CANNOT_JUDGE_TEXT[reason].slice(0, 300), evidence: [], confidence: 'low' as const })),
      criteriaSeen: [...packet.criterionKeys],
      summary: CANNOT_JUDGE_TEXT[reason],
      quotesDropped: 0,
      droppedByReason: {},
      injectionSeen: packet.injection.suspected,
      cannotJudge: `precheck:${reason}`,
    },
  };
}
