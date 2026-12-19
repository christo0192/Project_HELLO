/**
 * Ask Hiku's own review (M047 S3), design A3: how sure Hiku is, and when it must say "cannot judge".
 * Pure. Confidence comes from RULES ONLY: the reviewer cannot choose it. The inputs and the result of every
 * condition are returned as `confidence_basis` and stored next to the review, so anyone can see why.
 *
 *  high    the session completed, and evidence_answered / evidence_planned is at least 0.8 (with no plan: at
 *          least 6 substantive candidate turns); the transcript was not cut; every decisive item has at least
 *          one verified quote; the scorer's row is neither partial nor incomplete_evidence; and no more than
 *          20% of the quotes were dropped.
 *  medium  answered ratio at least 0.6 (with no plan: at least 4 substantive turns), decisive items with a
 *          verified quote at least two thirds, dropped quotes at most 20%.
 *  low     anything else, and always when more than 20% of the quotes were dropped (a sign of invented evidence).
 *
 * A "decisive item" is every criterion asked (a check or an open question: an `answered` criterion counts only with
 * a verified quote of the candidate's words), and every metric where Hiku's level differs from the scorer's by
 * at least one level (both being scored).
 *
 * Choices where the design is silent: with no plan the medium floor is 4 substantive turns (3 is the "cannot
 * judge" floor, 6 is high); with no quotes at all, nothing is dropped, so the dropped share is 0.
 */

export const CONFIDENCE_RULES_VERSION = 1;

/** Fewer substantive answers than this: Hiku cannot judge (the floor the owner set for communication, 0150). */
export const MIN_SUBSTANTIVE_ANSWERS = 3;
export const HIGH_RATIO = 0.8;
export const MEDIUM_RATIO = 0.6;
export const HIGH_TURNS_NO_PLAN = 6;
export const MEDIUM_TURNS_NO_PLAN = 4;
/** At most this share of the quotes may be dropped (a fifth), for high and for medium. */
export const MAX_DROPPED_NUM = 1;
export const MAX_DROPPED_DEN = 5;

export type Confidence = 'high' | 'medium' | 'low';

export interface DecisiveItem {
  /** `criterion:<key>` or `metric:<key>`. */
  id: string;
  verifiedQuotes: number;
}

export interface ConfidenceInput {
  sessionCompleted: boolean;
  evidenceAnswered: number | null;
  evidencePlanned: number | null;
  substantiveCandidateTurns: number;
  transcriptCut: boolean;
  scorerPartial: boolean;
  scorerStatus: 'complete' | 'incomplete_evidence' | null;
  decisive: readonly DecisiveItem[];
  quotesKept: number;
  quotesDropped: number;
}

export interface ConfidenceBasis {
  rules_version: number;
  session_completed: boolean;
  evidence_answered: number | null;
  evidence_planned: number | null;
  /** answered / planned, or null when there is no plan. */
  answered_ratio: number | null;
  substantive_turns: number;
  transcript_cut: boolean;
  scorer_partial: boolean;
  scorer_status: 'complete' | 'incomplete_evidence' | null;
  decisive_total: number;
  decisive_with_quote: number;
  quotes_kept: number;
  quotes_dropped: number;
  /** Share of quotes dropped, 0..1, to four places. */
  dropped_share: number;
  /** Each rule of "high" and of "medium", true or false. */
  high: Record<string, boolean>;
  medium: Record<string, boolean>;
  result: Confidence;
  /** Why a review was refused or limited before or after the model (set by the caller; never model text). */
  cannot_judge_reason?: string;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function computeConfidence(input: ConfidenceInput): { confidence: Confidence; basis: ConfidenceBasis } {
  const planned = input.evidencePlanned;
  const hasPlan = planned !== null && planned > 0 && input.evidenceAnswered !== null;
  const ratio = hasPlan ? input.evidenceAnswered! / planned! : null;
  const total = input.quotesKept + input.quotesDropped;
  const droppedOk = input.quotesDropped * MAX_DROPPED_DEN <= total * MAX_DROPPED_NUM;
  const decisiveTotal = input.decisive.length;
  const withQuote = input.decisive.filter((d) => d.verifiedQuotes >= 1).length;
  const allDecisive = withQuote === decisiveTotal;
  const twoThirds = withQuote * 3 >= decisiveTotal * 2;

  const high = {
    session_completed: input.sessionCompleted,
    answered: ratio !== null ? ratio >= HIGH_RATIO : input.substantiveCandidateTurns >= HIGH_TURNS_NO_PLAN,
    transcript_whole: !input.transcriptCut,
    every_decisive_item_has_a_quote: allDecisive,
    scorer_row_whole: !input.scorerPartial && input.scorerStatus !== 'incomplete_evidence',
    dropped_at_most_a_fifth: droppedOk,
  };
  const medium = {
    answered: ratio !== null ? ratio >= MEDIUM_RATIO : input.substantiveCandidateTurns >= MEDIUM_TURNS_NO_PLAN,
    two_thirds_of_decisive_items_have_a_quote: twoThirds,
    dropped_at_most_a_fifth: droppedOk,
  };

  const confidence: Confidence = !droppedOk
    ? 'low'
    : Object.values(high).every(Boolean)
      ? 'high'
      : Object.values(medium).every(Boolean)
        ? 'medium'
        : 'low';

  return {
    confidence,
    basis: {
      rules_version: CONFIDENCE_RULES_VERSION,
      session_completed: input.sessionCompleted,
      evidence_answered: input.evidenceAnswered,
      evidence_planned: input.evidencePlanned,
      answered_ratio: ratio === null ? null : round4(ratio),
      substantive_turns: input.substantiveCandidateTurns,
      transcript_cut: input.transcriptCut,
      scorer_partial: input.scorerPartial,
      scorer_status: input.scorerStatus,
      decisive_total: decisiveTotal,
      decisive_with_quote: withQuote,
      quotes_kept: input.quotesKept,
      quotes_dropped: input.quotesDropped,
      dropped_share: total === 0 ? 0 : round4(input.quotesDropped / total),
      high,
      medium,
      result: confidence,
    },
  };
}

// ── "cannot judge" before any model work ────────────────────────────────

/** Why Hiku must say "cannot judge" without asking the model. */
export type CannotJudgeBefore = 'no_transcript' | 'not_phone' | 'too_little_speech';

/**
 * The conditions that need no model: no transcript, not a phone screening (R1 waits for a later slice), or fewer
 * than 3 substantive answers. Null when the review may go ahead. (A candidate under a block or an erasure
 * request is refused even earlier, by the caller, with the database's own facts.)
 */
export function mustSayCannotJudge(facts: { hasTranscript: boolean; channel: 'phone' | 'r1' | 'other'; substantiveCandidateTurns: number }): CannotJudgeBefore | null {
  if (!facts.hasTranscript) return 'no_transcript';
  if (facts.channel !== 'phone') return 'not_phone';
  if (facts.substantiveCandidateTurns < MIN_SUBSTANTIVE_ANSWERS) return 'too_little_speech';
  return null;
}

/** A confidence basis for a review that stopped at "cannot judge": low, with the reason. */
export function cannotJudgeBasis(reason: string, input: Omit<ConfidenceInput, 'decisive' | 'quotesKept' | 'quotesDropped'>): { confidence: Confidence; basis: ConfidenceBasis } {
  const r = computeConfidence({ ...input, decisive: [], quotesKept: 0, quotesDropped: 0 });
  return { confidence: 'low', basis: { ...r.basis, result: 'low', cannot_judge_reason: reason } };
}
