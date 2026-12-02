/**
 * The R1 verdict an AI result stands on, even when the trust gate failed (owner, 2026-11-26).
 *
 * THE RULE. The owner picked "Show and act on it" (his words: "doesn't matter even for human review
 * generate a ai recommendation score"): a gate failure must not blank the AI verdict; the failed
 * checks stay visible as the reasons the result needs human review. The `assessments.recommendation`
 * COLUMN cannot carry that (its CHECK admits advance, hold, reject; `human_review` is stored NULL,
 * services/r1-assessment.ts), but the scorer keeps its own verdict in the row:
 * `raw.r1.scored_recommendation` is the verdict of the MEDIAN overall score (lib/r1/scorer.ts
 * `aggregateR1Runs`: advance, hold or reject whenever an overall exists; `human_review` only when
 * no metric was scored, so there is no overall). Neither the gate, nor a disagreement between the
 * scoring runs, nor an invalid quote changes it: those are recorded in `raw.r1.gate.failures`
 * (`runs_disagree`, `evidence_invalid`, `scoring_incomplete` beside the gate's own codes) and are
 * told as reasons, never used to withhold the verdict (owner, 2026-12-02: "nothing on this should
 * block a verdict candidate side nor the bot side").
 *
 * `r1VerdictOf(fields)` answers:
 *   - the COLUMN's verdict when it holds advance, hold or reject (needsHumanReview false);
 *   - else the scorer's own verdict, needsHumanReview true, with the gate's failure codes, when ALL
 *     hold: the column is NULL, `raw.r1.outcome` is exactly `scored`, `raw.r1.valid` is exactly
 *     false, `raw.r1.scored_recommendation` is advance, hold or reject, and `raw.r1.gate.failures`
 *     is a list of 1..16 closed codes;
 *   - else null: a real placeholder (`scoring_failed`, `no_candidate_speech`: outcome not `scored`),
 *     a result with no overall score (`scored_recommendation` `human_review`), a role-play too
 *     short to score (`too_few_candidate_turns` among the failures: fewer than the gate's 8
 *     qualifying candidate turns; owner, 2026-12-02: below a minimum of role-play the skills are
 *     "not enough evidence", not a low score), or any field it cannot read strictly. A verdict is
 *     never made up.
 * It reads ONLY those five closed fields, passed in by the caller: never `raw` itself, `evidence`,
 * a rationale or a transcript.
 *
 * `r1GateFailureWords(code)` turns a closed failure code into the same plain sentence HR reads on
 * the R1 review page (web/src/lib/r1-review.ts, `CHECK_WORDS`; a test keeps the two in step); an
 * unknown code reads as "Another check did not pass."
 *
 * Pure: no I/O, no clock.
 */

export const R1_VERDICTS = Object.freeze(['advance', 'hold', 'reject'] as const);
export type R1Verdict = (typeof R1_VERDICTS)[number];

/** The closed fields the rule reads, as a select returns them (loosely typed). */
export interface R1VerdictFields {
  /** `assessments.recommendation` (advance | hold | reject | NULL). */
  readonly recommendation?: unknown;
  /** `raw.r1.outcome`. */
  readonly r1Outcome?: unknown;
  /** `raw.r1.scored_recommendation`. */
  readonly r1ScoredRecommendation?: unknown;
  /** `raw.r1.valid`. */
  readonly r1Valid?: unknown;
  /** `raw.r1.gate.failures`. */
  readonly r1GateFailures?: unknown;
}

export type R1VerdictRead =
  | { readonly verdict: R1Verdict; readonly needsHumanReview: false }
  | { readonly verdict: R1Verdict; readonly needsHumanReview: true; readonly gateFailures: readonly string[] };

/** The most gate failure codes the scorer keeps (services/r1-assessment.ts slices to 16). */
export const R1_GATE_FAILURES_MAX = 16;
const GATE_CODE = /^[a-z0-9_]{1,64}(?::[a-z0-9_]{1,32})?$/;
/** The gate's "fewer than 8 qualifying candidate role-play turns" code: too little to score. */
export const R1_TOO_SHORT_TO_SCORE = 'too_few_candidate_turns';

const isVerdict = (value: unknown): value is R1Verdict =>
  value === 'advance' || value === 'hold' || value === 'reject';

/** The verdict a result stands on (see the header), or null. Never throws. */
export function r1VerdictOf(fields: R1VerdictFields | null | undefined): R1VerdictRead | null {
  if (fields === null || typeof fields !== 'object') return null;
  if (isVerdict(fields.recommendation)) return Object.freeze({ verdict: fields.recommendation, needsHumanReview: false as const });
  if (fields.recommendation !== null && fields.recommendation !== undefined) return null;
  if (fields.r1Outcome !== 'scored' || fields.r1Valid !== false || !isVerdict(fields.r1ScoredRecommendation)) return null;
  const failures = fields.r1GateFailures;
  if (!Array.isArray(failures) || failures.length < 1 || failures.length > R1_GATE_FAILURES_MAX) return null;
  if (!failures.every((code) => typeof code === 'string' && GATE_CODE.test(code))) return null;
  if (failures.includes(R1_TOO_SHORT_TO_SCORE)) return null;
  return Object.freeze({
    verdict: fields.r1ScoredRecommendation,
    needsHumanReview: true as const,
    gateFailures: Object.freeze([...(failures as string[])]),
  });
}

/**
 * The plain sentence of each gate failure code: the same words as the R1 review page
 * (web/src/lib/r1-review.ts `CHECK_WORDS`). Frozen.
 */
export const R1_GATE_FAILURE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  roleplay_duration_unknown: 'The length of the role-play could not be measured.',
  roleplay_too_short: 'The role-play was too short to score reliably.',
  too_few_candidate_turns: 'The candidate took too few turns in the role-play.',
  family_missing: 'The learner did not raise every planned objection.',
  push_missing: 'The learner did not press every planned objection.',
  family_slip: 'An objection came later than planned.',
  family_slip_unknown: 'The timing of an objection could not be confirmed.',
  counter_missing: 'The learner did not make the planned counter-offer.',
  counter_slip: 'The counter-offer came later than planned.',
  counter_slip_unknown: 'The timing of the counter-offer could not be confirmed.',
  need_reveal_turn_unknown: 'The turn where a need was revealed could not be confirmed.',
  unprobed_reveal: 'A need came out without the candidate asking for it.',
  out_of_level_commitment: 'The learner committed further than the script allows.',
  out_of_level_concession: 'The learner conceded further than the script allows.',
  guard_hits: 'The learner went off script too often.',
  fidelity_facts_missing: 'The facts about how the interview ran were not recorded.',
  latency_unknown: 'The AI voice\'s response time could not be measured.',
  latency_p95_exceeded: 'The AI voice was slow to respond.',
  stt_sanity: 'The speech-to-text looked unreliable.',
  scoring_incomplete: 'Scoring did not finish.',
  runs_disagree: 'The two scoring runs disagreed.',
  evidence_invalid: 'A quote could not be matched to the transcript.',
  system_failure_outcome: 'The interview ended on a system failure.',
  session_not_completed: 'The interview did not finish.',
  session_not_clean: 'The interview did not end cleanly.',
});

/** The sentence for an unknown code. */
export const R1_GATE_FAILURE_OTHER = 'Another check did not pass.';

/** "family_missing:f2" -> its plain sentence (the family is detail a reader cannot act on). */
export function r1GateFailureWords(code: string): string {
  const head = typeof code === 'string' ? code.split(':')[0] ?? '' : '';
  return Object.prototype.hasOwnProperty.call(R1_GATE_FAILURE_WORDS, head) ? R1_GATE_FAILURE_WORDS[head]! : R1_GATE_FAILURE_OTHER;
}
