/**
 * The R1 verdict: which verdict is stored and acted on, which one a reader is shown, and the words for
 * the checks that failed. The one R1 verdict helper (the scorer, the review API, the R1 lists and the
 * Meet Ashby card all read it).
 *
 * THE OWNER'S DECISIONS (quoted, AUTHORITATIVE).
 *   2026-11-26, "Show and act on it": "doesn't matter even for human review generate a ai
 *   recommendation score".
 *   2026-12-02: always show the verdict and overall score with the failed checks as warnings, "yes do
 *   this"; "nothing on this should block a verdict candidate side nor the bot side."; a minimum amount
 *   of role-play before scoring, "yes"; the round's result stays the latest attempt.
 *
 * DECIDING (`decideR1Verdict`, the scorer; switch `R1_VERDICT_ALWAYS_ACTS`, default on, config.ts).
 *   - Too little role-play is not scored: `r1BelowScoringFloor` (lib/r1/gate.ts), fewer than the
 *     gate's 8 qualifying candidate role-play turns, the very condition the gate records as
 *     `too_few_candidate_turns` (`R1_TOO_SHORT_TO_SCORE`). No model call, every metric
 *     `insufficient_evidence`, no overall, no verdict, no status effect (outcome `too_little_roleplay`).
 *   - Otherwise, whenever the scorer produced an overall, the verdict is the scored one
 *     (`raw.r1.scored_recommendation`: the 65/45 thresholds on the median-based overall, with the
 *     integrity cap; lib/r1/scorer.ts `aggregateR1Runs`). No gate failure, run disagreement, invalid
 *     quote or session end turns it into `human_review`: it is stored in the COLUMN, attached to the
 *     round and acted on exactly as a gate-passing verdict is. The checks stay recorded in `raw.r1`
 *     (`valid`, `gate.failures`, `agreement`) and are told as warnings.
 *   - Off: the old rule. A verdict decides only when the gate passed and the three runs were trusted
 *     (column NULL otherwise), and every role-play is scored.
 *
 * READING A STORED RESULT (`r1VerdictOf`, the Meet card; `r1ShownVerdict`, the review page and lists).
 *   - the COLUMN's verdict when it holds advance, hold or reject; with the failed checks
 *     (needsHumanReview true) whenever `raw.r1.gate.failures` is a list of 1..16 closed codes, so a
 *     verdict decided over failed checks always carries its reasons;
 *   - else (an assessment written before the rule: the column NULL because a check failed) the
 *     scorer's own verdict, needsHumanReview true, with the gate's failure codes, when ALL hold: the
 *     column is NULL, `raw.r1.outcome` is exactly `scored`, `raw.r1.valid` is exactly false,
 *     `raw.r1.scored_recommendation` is advance, hold or reject, and `raw.r1.gate.failures` is a list of
 *     1..16 closed codes. BY DISPLAY ONLY: no stored row is rewritten and nothing acts on it again;
 *   - else null: a real placeholder (`scoring_failed`, `no_candidate_speech`, `too_little_roleplay`:
 *     outcome not `scored`), a result with no overall score (`scored_recommendation` `human_review`),
 *     a role-play too short to score (`too_few_candidate_turns` among the failures), or any field it
 *     cannot read strictly. A verdict is never made up.
 * They read ONLY closed fields, passed in by the caller: never `raw` itself, `evidence`, a rationale
 * or a transcript.
 *
 * `r1GateFailureWords(code)` turns a closed failure code into the same plain sentence HR reads on
 * the R1 review page (web/src/lib/r1-review.ts, `CHECK_WORDS`; a test keeps the two in step); an
 * unknown code reads as "Another check did not pass."
 *
 * Pure: no I/O, no clock, no environment (callers pass the switch).
 */

import { R1_GATE_LIMITS } from './gate.js';
import type { R1Recommendation } from './scorer.js';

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
  const failures = closedFailures(fields.r1GateFailures);
  if (isVerdict(fields.recommendation)) {
    // The decided verdict. Decided over failed checks (R1_VERDICT_ALWAYS_ACTS), it carries them.
    return failures === null
      ? Object.freeze({ verdict: fields.recommendation, needsHumanReview: false as const })
      : Object.freeze({ verdict: fields.recommendation, needsHumanReview: true as const, gateFailures: failures });
  }
  if (fields.recommendation !== null && fields.recommendation !== undefined) return null;
  if (fields.r1Outcome !== 'scored' || fields.r1Valid !== false || !isVerdict(fields.r1ScoredRecommendation)) return null;
  if (failures === null || failures.includes(R1_TOO_SHORT_TO_SCORE)) return null;
  return Object.freeze({
    verdict: fields.r1ScoredRecommendation,
    needsHumanReview: true as const,
    gateFailures: failures,
  });
}

/** `raw.r1.gate.failures` as 1..16 closed codes, frozen; null for anything else (none, or unreadable). */
function closedFailures(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > R1_GATE_FAILURES_MAX) return null;
  if (!value.every((code) => typeof code === 'string' && GATE_CODE.test(code))) return null;
  return Object.freeze([...(value as string[])]);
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
  runs_disagree: 'The scoring runs disagreed.',
  evidence_invalid: 'A quote could not be matched to the transcript.',
  system_failure_outcome: 'The interview ended on a system failure.',
  session_not_completed: 'The interview did not finish.',
  session_not_clean: 'The interview did not end cleanly.',
  media_off_outcome: 'The interviewer ended the interview because the candidate\'s camera or microphone stayed off.',
});

/** The sentence for an unknown code. */
export const R1_GATE_FAILURE_OTHER = 'Another check did not pass.';

/** "family_missing:f2" -> its plain sentence (the family is detail a reader cannot act on). */
export function r1GateFailureWords(code: string): string {
  const head = typeof code === 'string' ? code.split(':')[0] ?? '' : '';
  return Object.prototype.hasOwnProperty.call(R1_GATE_FAILURE_WORDS, head) ? R1_GATE_FAILURE_WORDS[head]! : R1_GATE_FAILURE_OTHER;
}

// ── Deciding (the scorer) ───────────────────────────────────────────────────────────────────────

export type R1VerdictPolicy = 'always_acts' | 'gate';

/** The outcome (and placeholder code) of a role-play below the scoring floor: never scored. */
export const R1_TOO_LITTLE_ROLEPLAY = 'too_little_roleplay';

export interface R1VerdictDecisionInput {
  /** `R1_VERDICT_ALWAYS_ACTS`. */
  readonly alwaysActs: boolean;
  readonly gatePassed: boolean;
  /** The scorer's `recommendation`: `human_review` unless complete, in agreement and evidence-valid. */
  readonly trusted: R1Recommendation;
  /** The scorer's `scoredRecommendation`: the median verdict, `human_review` only with no overall. */
  readonly scored: R1Recommendation;
}

export interface R1VerdictDecision {
  /** Stored in `assessments.recommendation` (NULL for `human_review`), attached and applied. */
  readonly recommendation: R1Recommendation;
  /** The gate passed and the three runs were trusted: `raw.r1.valid`. False is a warning under `always_acts`. */
  readonly valid: boolean;
  /** A verdict exists and acts: `p_valid` of `r1_attach_assessment`. */
  readonly decides: boolean;
  readonly policy: R1VerdictPolicy;
}

export function decideR1Verdict(input: R1VerdictDecisionInput): R1VerdictDecision {
  const valid = input.gatePassed && input.trusted !== 'human_review';
  if (!input.alwaysActs) {
    return { recommendation: valid ? input.trusted : 'human_review', valid, decides: valid, policy: 'gate' };
  }
  const decides = isVerdict(input.scored);
  return { recommendation: decides ? input.scored : 'human_review', valid, decides, policy: 'always_acts' };
}

// ── Showing (the review page and the R1 lists) ──────────────────────────────────────────────────

/**
 * The outcome of a structured interview below its cut-short floor (design v3, 6.5 step 0): no verdict.
 * Written only by the structured scorer (lib/r1/structured/assessment.ts), never for a role-play.
 */
export const R1_STRUCTURED_CUT_SHORT_OUTCOME = 'too_little_interview';

/** What a reader is shown for one assessment. */
export interface R1ShownVerdict {
  /**
   * `verdict`: a verdict and overall (a structured verdict may have no overall); `not_enough_roleplay`:
   * the role-play floor; `cut_short`: a structured interview below its floor; `not_scored`: neither.
   */
  readonly state: 'verdict' | 'not_enough_roleplay' | 'cut_short' | 'not_scored';
  readonly recommendation: R1Verdict | null;
  readonly overall: number | null;
  /**
   * `decided`: the column, the verdict that was decided (and acted on). `stored`: an assessment written
   * before the rule, shown from `raw.r1.scored_recommendation` by display only (never acted on).
   */
  readonly source: 'decided' | 'stored' | null;
  /** A check failed or the runs did not fully agree: the verdict stands, with warnings. */
  readonly has_warnings: boolean;
  /** The qualifying candidate role-play turns, when recorded. */
  readonly qualifying_turns: number | null;
  /** The floor, so the page can say "3 of 8". */
  readonly min_turns: number;
  /**
   * Present (true) only for a structured interview's result: the lists show its verdict WORD, never a
   * number (design v3, m15). Absent for every role-play result, so a role-play answer is unchanged.
   */
  readonly structured?: true;
}

/** The closed fields `r1ShownVerdict` reads, as a select returns them (loosely typed). */
export interface R1ShownVerdictFields extends R1VerdictFields {
  /** `assessments.overall_score` (numeric: may arrive as a string). */
  readonly overallScore?: unknown;
  /** `raw.r1.agreement.runs_agree`. */
  readonly r1RunsAgree?: unknown;
  /** `raw.r1.administration_quality.counts.qualifyingTurns`. */
  readonly r1QualifyingTurns?: unknown;
  /** `raw.r1.structured.schema`: set only on a structured interview's assessment. */
  readonly r1Structured?: unknown;
}

/** A structured assessment's marker: `raw.r1.structured.schema` 1 (a JSON number, or text by `->>`). */
function isStructuredMarker(value: unknown): boolean {
  return value === 1 || value === '1';
}

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * What to show for one assessment: the stored verdict `r1VerdictOf` reads (with the switch off, only
 * the column's, as before the rule), the floor's "not enough role-play", or not scored. Never throws.
 */
export function r1ShownVerdict(fields: R1ShownVerdictFields | null | undefined, alwaysActs: boolean): R1ShownVerdict {
  const f = fields ?? {};
  const turns = finite(f.r1QualifyingTurns);
  const base = {
    qualifying_turns: turns !== null && Number.isInteger(turns) && turns >= 0 ? turns : null,
    min_turns: R1_GATE_LIMITS.MIN_QUALIFYING_TURNS,
  };
  const none = (state: 'not_enough_roleplay' | 'not_scored'): R1ShownVerdict =>
    ({ state, recommendation: null, overall: null, source: null, has_warnings: false, ...base });

  // Structured Lexy bots (design v3, 6.6, M2): its own rule, decided by the after-call scorecard. A
  // verdict is shown with its word even when there is no overall; the cut-short floor is its own state.
  // The switch is the role-play's and does not apply: a structured verdict always decides.
  if (isStructuredMarker(f.r1Structured) || f.r1Outcome === R1_STRUCTURED_CUT_SHORT_OUTCOME) {
    const structured = { structured: true as const };
    if (f.r1Outcome === R1_STRUCTURED_CUT_SHORT_OUTCOME) {
      return { state: 'cut_short', recommendation: null, overall: null, source: null, has_warnings: false, ...base, ...structured };
    }
    if (isVerdict(f.recommendation)) {
      return {
        state: 'verdict',
        recommendation: f.recommendation,
        overall: finite(f.overallScore),
        source: 'decided',
        has_warnings: f.r1Valid === false || f.r1RunsAgree === false,
        ...base,
        ...structured,
      };
    }
    return { ...none('not_scored'), ...structured };
  }

  if (f.r1Outcome === R1_TOO_LITTLE_ROLEPLAY) return none('not_enough_roleplay');
  const columnHolds = isVerdict(f.recommendation);
  // The switch off: the old page, where a withheld verdict reads as not scored.
  const read = columnHolds || alwaysActs ? r1VerdictOf(f) : null;
  const overall = finite(f.overallScore);
  if (read && overall !== null) {
    return {
      state: 'verdict',
      recommendation: read.verdict,
      overall,
      source: columnHolds ? 'decided' : 'stored',
      has_warnings: read.needsHumanReview || f.r1Valid === false || f.r1RunsAgree === false,
      ...base,
    };
  }
  const failures = closedFailures(f.r1GateFailures);
  if (alwaysActs && f.r1Outcome === 'scored' && failures?.includes(R1_TOO_SHORT_TO_SCORE)) return none('not_enough_roleplay');
  return none('not_scored');
}

/** The same, from a stored row with its `raw` (the review page reads the whole row). Closed fields only. */
export function r1ShownVerdictOfRow(
  row: { readonly recommendation?: unknown; readonly overall_score?: unknown; readonly raw?: unknown },
  alwaysActs: boolean,
): R1ShownVerdict {
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const r1 = record(record(row.raw).r1);
  return r1ShownVerdict({
    recommendation: row.recommendation,
    overallScore: row.overall_score,
    r1Outcome: r1.outcome,
    r1ScoredRecommendation: r1.scored_recommendation,
    r1Valid: r1.valid,
    r1GateFailures: record(r1.gate).failures,
    r1RunsAgree: record(r1.agreement).runs_agree,
    r1QualifyingTurns: record(record(r1.administration_quality).counts).qualifyingTurns,
    r1Structured: record(r1.structured).schema,
  }, alwaysActs);
}

/**
 * The `assessments` select for a list that shows a round's result: the columns, and the closed fields
 * of `raw.r1` each by its own JSON path (PostgREST `alias:column->key->>key`), never `raw` itself.
 * `r1_structured` is null for every role-play row.
 */
export const R1_SHOWN_VERDICT_COLUMNS =
  'id,recommendation,overall_score,'
  + 'r1_outcome:raw->r1->>outcome,r1_scored_recommendation:raw->r1->>scored_recommendation,'
  + 'r1_valid:raw->r1->valid,r1_gate_failures:raw->r1->gate->failures,'
  + 'r1_runs_agree:raw->r1->agreement->runs_agree,'
  + 'r1_qualifying_turns:raw->r1->administration_quality->counts->qualifyingTurns,'
  + 'r1_structured:raw->r1->structured->>schema';

/** One row of `R1_SHOWN_VERDICT_COLUMNS`, as the shown verdict. */
export function r1ShownVerdictOfSelect(row: Record<string, unknown>, alwaysActs: boolean): R1ShownVerdict {
  return r1ShownVerdict({
    recommendation: row.recommendation,
    overallScore: row.overall_score,
    r1Outcome: row.r1_outcome,
    r1ScoredRecommendation: row.r1_scored_recommendation,
    r1Valid: row.r1_valid,
    r1GateFailures: row.r1_gate_failures,
    r1RunsAgree: row.r1_runs_agree,
    r1QualifyingTurns: row.r1_qualifying_turns,
    r1Structured: row.r1_structured,
  }, alwaysActs);
}
