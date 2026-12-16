/**
 * ashby/thin-scorecard.ts — the Ashby scorecard of a THIN call (request 2A).
 *
 * Owner decision (2026-12-15, verbatim): "Write a scorecard for thin calls too,
 * clearly marked as thin (for example "answered 2 of 10 questions") ... as well
 * as going forward apply this for all scorecards." Stage moves: "Same as today"
 * (the card and the tag are written, nobody is moved).
 *
 * A thin call is an assessment whose interview coverage was graded
 * `insufficient` (C3, migration 0114 §4, lib/scorecards/evidence.ts). Until this
 * change its card was held from Ashby at four gates (the completion observer,
 * `enqueueScorecardWrite`, the worker and the saga). With the switch on, each
 * gate lets it through, and the card's Summary opens with the thin line below.
 *
 * THE LINE is built ONLY from the stored columns `evidence_grade`,
 * `evidence_reason`, `evidence_answered` and `evidence_planned`, so the
 * enqueue-time and execute-time builds of one row are identical (the marker
 * hashes the Summary). It is ASCII and never uses the word "evidence". It holds
 * no digit other than the two counts.
 *
 * THE GUARD. A thin card must never reach Ashby without its line: a card cannot
 * be retracted. {@link hasThinCallLine} is checked after every build of a thin
 * source (enqueue and execute), and a card without it is refused
 * ({@link THIN_MARK_MISSING}).
 *
 * KILL SWITCH. `ASHBY_THIN_SCORECARDS_ENABLED`: only the literal `true` is on
 * (code default OFF, `"true"` in fly.toml [env]). Off, every gate behaves as it
 * did before this change. Cards already written stay in Ashby.
 */

/** Kill switch. Exactly `'true'` is on. */
export function thinScorecardsEnabled(): boolean {
  return process.env.ASHBY_THIN_SCORECARDS_ENABLED === 'true';
}

/** Every thin line starts with this, and no other Summary does. */
export const THIN_CALL_PREFIX = 'Thin call';

/** The sanitized failure code when a thin card was built without its line. */
export const THIN_MARK_MISSING = 'thin_mark_missing';

/** Closes every thin line: the rating is a lean, not a decision. */
const LEAN = 'Treat the rating as a lean, not a decision.';

/** The stored evidence columns of one assessment revision. */
export interface ThinCallEvidence {
  readonly grade: unknown;
  readonly reason: unknown;
  readonly answered: unknown;
  readonly planned: unknown;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The first Summary line of a thin card, or null when the row is not thin
 * (grade `decision`, NULL or anything else). Pure and total.
 *
 *   counts known:       "Thin call: answered 2 of 10 planned questions. ..."
 *   cut off on our side: "Thin call (cut off on our side): answered 1 of 5 ..."
 *   not measurable:     "Thin call: the share of planned questions answered could not be measured. ..."
 *   counts unknown:     "Thin call: too little of the planned interview took place to decide. ..."
 *
 * Counts are known only when both are non-negative integers, planned is at
 * least 1 and answered is at most planned; anything else reads as unknown.
 */
export function thinCallLine(evidence: ThinCallEvidence | null | undefined): string | null {
  if (!evidence || evidence.grade !== 'insufficient') return null;
  const head = evidence.reason === 'infra_interrupted' ? `${THIN_CALL_PREFIX} (cut off on our side)` : THIN_CALL_PREFIX;
  if (evidence.reason === 'evidence_read_failed') {
    return `${head}: the share of planned questions answered could not be measured. ${LEAN}`;
  }
  const answered = count(evidence.answered);
  const planned = count(evidence.planned);
  if (answered !== null && planned !== null && planned >= 1 && answered <= planned) {
    return `${head}: answered ${answered} of ${planned} planned questions. ${LEAN}`;
  }
  return `${head}: too little of the planned interview took place to decide. ${LEAN}`;
}

/** True iff a built Summary opens with a thin line. */
export function hasThinCallLine(summary: unknown): boolean {
  return typeof summary === 'string' && summary.startsWith(THIN_CALL_PREFIX);
}
