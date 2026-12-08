/**
 * ashby-partner/products/r1.ts — cancelling the R1 interview ("mock call") of an Ashby partner
 * assessment through its round.
 *
 * THE START LIVES IN products/r1-book.ts. Part A's browser start (a round and a 72-hour capacity hold
 * at start, `partner_start_r1_assessment`, 0165) is retired: slice S3 removed it from TypeScript and
 * 0167 revoked its grant (ruling R6). What stays here is part A's round cancel, which the /book
 * channel reuses (products/r1-book.ts), and the cancel of a `browser` channel row, which cannot exist
 * in practice but keeps working.
 *
 * CANCEL. The existing `r1_transition_round(round, 'cancel', version, null, null)` exactly as the
 * staff route calls it (routes/r1.ts); cancelling a round queues the jobs that cancel its live Meet
 * bookings (0142). Idempotent: an assessment that is already cancelled answers cancelled again; one
 * whose round already finished is recorded as such. Cancelling is the safe direction, so it is not
 * gated on R1_ENABLED or on ASHBY_PARTNER_PRODUCTS.
 */

import type { PartnerStore } from '../store.js';

export interface R1CancelDeps {
  store: Pick<PartnerStore, 'findAssessment' | 'readRound' | 'cancelRound' | 'settleAssessment'>;
  nowMs: () => number;
}

export type R1CancelOutcome =
  /** Cancelled now or before: answer with `cancelled_reason`. */
  | { kind: 'cancelled' }
  /** The interview already finished; nothing to cancel. */
  | { kind: 'finished' }
  | { kind: 'not_found' }
  | { kind: 'conflict' };

const TERMINAL_ROUND = new Set(['completed', 'expired', 'cancelled']);

/** The answer for an assessment that is no longer starting or active. */
export function settledCancelOutcome(state: string): R1CancelOutcome | null {
  if (state === 'cancelled') return { kind: 'cancelled' };
  if (state === 'completed' || state === 'failed') return { kind: 'finished' };
  return null;
}

/**
 * Part A's cancel of a live assessment through its round: no round -> settled `cancelled`
 * (`cancelled_in_ashby`); a live round -> `r1_transition_round` cancel (one retry on a version
 * conflict), then settled; a round that already finished -> settled from the round (completed,
 * or cancelled with `round_expired` / `round_cancelled`).
 */
export async function cancelAssessmentRound(
  deps: Pick<R1CancelDeps, 'store' | 'nowMs'>,
  connectionId: string,
  assessmentId: string,
  roundId: string | null,
): Promise<R1CancelOutcome> {
  const { store } = deps;
  const now = () => new Date(deps.nowMs()).toISOString();
  const settle = async (state: 'completed' | 'cancelled', code: string | null): Promise<R1CancelOutcome> => {
    await store.settleAssessment(connectionId, assessmentId, state, code, now());
    return state === 'cancelled' ? { kind: 'cancelled' } : { kind: 'finished' };
  };
  const settleFromRound = (status: string): Promise<R1CancelOutcome> =>
    status === 'completed'
      ? settle('completed', null)
      : settle('cancelled', status === 'expired' ? 'round_expired' : 'round_cancelled');

  if (!roundId) return settle('cancelled', 'cancelled_in_ashby');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const round = await store.readRound(roundId);
    if (!round) return settle('cancelled', 'round_missing');
    if (TERMINAL_ROUND.has(round.status)) return settleFromRound(round.status);
    const result = await store.cancelRound(round.id, round.version);
    if (result === 'ok') return settle('cancelled', 'cancelled_in_ashby');
    if (result === 'round_terminal') {
      const after = await store.readRound(round.id);
      return settleFromRound(after?.status ?? 'cancelled');
    }
    if (result !== 'version_conflict') return { kind: 'conflict' };
  }
  return { kind: 'conflict' };
}

/** Part A's cancel of a `browser` channel row: its round is the stored one. */
export async function cancelR1PartnerAssessment(
  deps: R1CancelDeps,
  connectionId: string,
  assessmentId: string,
): Promise<R1CancelOutcome> {
  const assessment = await deps.store.findAssessment(connectionId, assessmentId);
  if (!assessment || assessment.product !== 'r1') return { kind: 'not_found' };
  const settled = settledCancelOutcome(assessment.state);
  if (settled) return settled;
  return cancelAssessmentRound(deps, connectionId, assessmentId, assessment.interviewRoundId);
}
