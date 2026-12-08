/**
 * ashby-partner/products/r1.ts — starting and cancelling the R1 browser interview
 * ("mock call") for an Ashby partner assessment.
 *
 * START. The API has already validated the request and checked guards 1 (type
 * available) and 2 (application Active). Everything else happens in ONE database
 * transaction, `partner_start_r1_assessment` (0165): guards 3 to 7 under the
 * connection's row lock, the candidates row, the partner_assessments row and the
 * EXISTING `r1_send_round`, all rolled back when r1_send_round refuses.
 *
 * THE JOIN TOKEN. Minted here with the shared helpers (lib/invite-token.ts); only
 * its SHA-256 digest goes to the database, exactly as routes/r1.ts does. The join
 * URL is handed to the delivery port (a no-op in part A) and then dropped. It is
 * never returned, logged, stored or put in an error; the outcome types below
 * cannot carry it.
 *
 * CANCEL. The existing `r1_transition_round(round, 'cancel', version, null, null)`
 * exactly as the staff route calls it (routes/r1.ts). Idempotent: an assessment
 * that is already cancelled answers cancelled again; one whose round already
 * finished is recorded as such. Cancelling is the safe direction, so it is not
 * gated on R1_ENABLED or on ASHBY_PARTNER_PRODUCTS.
 */

import { generateInviteToken, hashInviteToken } from '../../../lib/invite-token.js';
import type { PartnerInviteDelivery } from '../delivery.js';
import { isStartRefusalCode, type StartRefusalCode } from '../errors.js';
import type { StartRequest } from '../schemas.js';
import type { PartnerStore } from '../store.js';

/** The same lifetime as a link sent from the staff page (routes/r1.ts). */
export const R1_PARTNER_LINK_TTL_MS = 72 * 3600_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface R1PartnerDeps {
  store: PartnerStore;
  delivery: PartnerInviteDelivery;
  nowMs: () => number;
  /** getR1Config().enabled, read per request. */
  r1Enabled: () => boolean;
  /** The first WEB_ORIGIN entry, read per request. */
  webOrigin: () => string;
  /** Closed-code sink for failures that must not change the answer (delivery). */
  onBackgroundError?: (code: string) => void;
}

export type R1StartOutcome =
  | { kind: 'started'; assessmentId: string }
  | { kind: 'replay'; assessmentId: string }
  | { kind: 'already_assessing' }
  | { kind: 'refused'; code: StartRefusalCode };

/** `<origin>/candidate/r1#<token>`, the same shape routes/r1.ts hands staff. */
export function r1JoinUrl(webOrigin: string, token: string): string {
  return `${webOrigin.split(',')[0]!.trim().replace(/\/+$/, '')}/candidate/r1#${token}`;
}

export async function startR1PartnerAssessment(
  deps: R1PartnerDeps,
  connectionId: string,
  request: StartRequest,
): Promise<R1StartOutcome> {
  const nowMs = deps.nowMs();
  const token = generateInviteToken();
  const answer = await deps.store.startR1({
    connectionId,
    assessmentTypeId: request.assessmentTypeId,
    applicationId: request.applicationId,
    candidateExternalId: request.candidateId,
    jobId: request.jobId,
    jobName: request.jobName,
    requestDigest: request.digest,
    candidateName: request.candidateName,
    candidateEmail: request.candidateEmail,
    linkTokenDigest: hashInviteToken(token),
    expiresAt: new Date(nowMs + R1_PARTNER_LINK_TTL_MS).toISOString(),
    r1Enabled: deps.r1Enabled(),
    now: new Date(nowMs).toISOString(),
  });

  const status = typeof answer.status === 'string' ? answer.status : 'unknown';
  const assessmentId = typeof answer.assessment_id === 'string' && UUID_RE.test(answer.assessment_id)
    ? answer.assessment_id.toLowerCase()
    : null;

  if (status === 'ok') {
    if (!assessmentId) throw new Error('ashby_partner_start_answer_malformed');
    try {
      await deps.delivery.deliver({ connectionId, assessmentId, joinUrl: r1JoinUrl(deps.webOrigin(), token) });
    } catch {
      deps.onBackgroundError?.('delivery_failed');
    }
    return { kind: 'started', assessmentId };
  }
  if (status === 'replay') {
    if (!assessmentId) throw new Error('ashby_partner_start_answer_malformed');
    return { kind: 'replay', assessmentId };
  }
  if (status === 'already_assessing') return { kind: 'already_assessing' };
  return { kind: 'refused', code: isStartRefusalCode(status) ? status : 'start_failed' };
}

export type R1CancelOutcome =
  /** Cancelled now or before: answer with `cancelled_reason`. */
  | { kind: 'cancelled' }
  /** The interview already finished; nothing to cancel. */
  | { kind: 'finished' }
  | { kind: 'not_found' }
  | { kind: 'conflict' };

const TERMINAL_ROUND = new Set(['completed', 'expired', 'cancelled']);

export async function cancelR1PartnerAssessment(
  deps: Pick<R1PartnerDeps, 'store' | 'nowMs'>,
  connectionId: string,
  assessmentId: string,
): Promise<R1CancelOutcome> {
  const { store } = deps;
  const now = () => new Date(deps.nowMs()).toISOString();
  const assessment = await store.findAssessment(connectionId, assessmentId);
  if (!assessment || assessment.product !== 'r1') return { kind: 'not_found' };
  if (assessment.state === 'cancelled') return { kind: 'cancelled' };
  if (assessment.state === 'completed' || assessment.state === 'failed') return { kind: 'finished' };

  const settle = async (state: 'completed' | 'cancelled', code: string | null): Promise<R1CancelOutcome> => {
    await store.settleAssessment(connectionId, assessmentId, state, code, now());
    return state === 'cancelled' ? { kind: 'cancelled' } : { kind: 'finished' };
  };
  const settleFromRound = (status: string): Promise<R1CancelOutcome> =>
    status === 'completed'
      ? settle('completed', null)
      : settle('cancelled', status === 'expired' ? 'round_expired' : 'round_cancelled');

  if (!assessment.interviewRoundId) return settle('cancelled', 'cancelled_in_ashby');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const round = await store.readRound(assessment.interviewRoundId);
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
