/**
 * ashby-partner/products/r1-book.ts — the R1 mock call on the /book channel (M042 part B, slice S3).
 *
 * START. The API has already validated the request and checked guards 1 (type available) and 2
 * (application Active). Who sends the invitation mail is the connection's mode (0211), read with the
 * connection when the key was checked:
 *   'hiku'  (every connection by default)
 *     1  the invitation must be sendable: `ASHBY_PARTNER_MAIL_ENABLED`, a configured mail provider and
 *        a usable `HIKU_INVITE_KEY` (N4: every mail, home included, needs the key for the suppression
 *        check). Otherwise `mail_unavailable` and NOTHING is written: a recruiter must never see
 *        "Invited" for a mail that cannot be sent.
 *     2  the address normalised (below), and its suppression HMACs under the current and the
 *        previous invitation key (R2).
 *   'ashby' (the home connection only, enforced by a check on the row): the recruiter sends the plain
 *        /book link with Ashby's own email, so neither the mail switch, a provider nor
 *        `HIKU_INVITE_KEY` is needed, and no HMAC is computed (the suppression list belongs to our
 *        sender). The address is still normalised and stored, exactly as in 'hiku'.
 *   The address Ashby sent is normalised exactly as /book normalises a typed one
 *   (`normalizeInviteEmail`); an unusable one is the incomplete-request answer naming
 *   `candidate.email`, and nothing is written. Then a fresh random invitation id and ONE transaction,
 *   `partner_start_r1_invitation` (0166, 0211): the guards under the connection's row lock, the mode
 *   read AGAIN from that locked row (a 'hiku' row called without HMACs answers `mail_unavailable` and
 *   writes nothing, so a mode switched in between can never leave an invitation nobody mails), the
 *   assessment (`channel 'book'`, the mode stored on it) and, in 'hiku' only, its outbox row and one job
 *   on `ashby-partner-mail`. No round and no capacity hold: capacity is taken when the candidate books.
 *   The outcome carries the mode the start function answered (a replay: the mode stored at start), and
 *   the route words Ashby's inline status from it.
 * Every answer maps to a closed outcome. The address, the HMACs and the invitation id go INTO the
 * call only; no outcome below can carry them, and nothing here logs.
 *
 * CANCEL. The assessment's CURRENT booking and round are read through `partner_assessment_view`
 * (never the stored booking or round id, which only the reconcile pass fills):
 *   no round yet      -> settled `cancelled` (`cancelled_in_ashby`); the invitation is closed, so its
 *                        link stops working. The view is read once more: a round that appeared while
 *                        the invitation was being closed (a booking in that instant) is cancelled too.
 *   a live round      -> part A's round cancel (products/r1.ts), which also cancels its live Meet
 *                        booking, then settled.
 *   a finished round  -> settled from the round, as part A does.
 * Idempotent: a cancelled assessment answers cancelled again and touches nothing. A `browser` channel
 * row (part A, cannot exist in practice) keeps part A's cancel.
 */

import { randomUUID } from 'node:crypto';
import { hikuMailProviderReady, type HikuMailConfig } from '../config.js';
import { isStartRefusalCode, type StartRefusalCode } from '../errors.js';
import { normalizeInviteEmail, partnerEmailHmacs } from '../invite-token.js';
import type { StartRequest } from '../schemas.js';
import type { AssessmentViewAnswer, InviteMailBy, PartnerInvitationStore } from '../store.js';
import {
  cancelAssessmentRound,
  cancelR1PartnerAssessment,
  settledCancelOutcome,
  type R1CancelDeps,
  type R1CancelOutcome,
} from './r1.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TERMINAL_ROUND = new Set(['completed', 'expired', 'cancelled']);

export interface R1BookStartDeps {
  store: Pick<PartnerInvitationStore, 'startR1Invitation'>;
  nowMs: () => number;
  /** getR1Config().enabled, read per request. */
  r1Enabled: () => boolean;
  /** The HIKU mail switches and keys, read per request. */
  mailConfig: () => HikuMailConfig;
  /** A fresh random invitation id (tests pin it). */
  newInviteId?: () => string;
}

export type R1BookStartOutcome =
  | { kind: 'started'; assessmentId: string; inviteMailBy: InviteMailBy }
  | { kind: 'replay'; assessmentId: string; inviteMailBy: InviteMailBy }
  | { kind: 'already_assessing' }
  /** The address Ashby sent is not usable after normalisation; nothing was written. */
  | { kind: 'invalid_email' }
  | { kind: 'refused'; code: StartRefusalCode };

/** The mail switch is on, the provider is configured, and the invitation key is usable. */
export function hikuInvitationsAvailable(config: HikuMailConfig): boolean {
  return config.mailEnabled && config.inviteKey !== null && hikuMailProviderReady(config);
}

export async function startR1BookInvitation(
  deps: R1BookStartDeps,
  connectionId: string,
  request: StartRequest,
  inviteMailBy: InviteMailBy,
): Promise<R1BookStartOutcome> {
  let suppressionHmacs: string[] = [];
  const inviteEmail = normalizeInviteEmail(request.candidateEmail);
  if (inviteMailBy === 'ashby') {
    // Ashby's own email carries the link: no HIKU mail, so nothing of our sender is needed.
    if (inviteEmail === null) return { kind: 'invalid_email' };
  } else {
    const config = deps.mailConfig();
    if (!hikuInvitationsAvailable(config) || config.inviteKey === null) {
      return { kind: 'refused', code: 'mail_unavailable' };
    }
    if (inviteEmail === null) return { kind: 'invalid_email' };
    suppressionHmacs = partnerEmailHmacs(inviteEmail, { current: config.inviteKey, previous: config.inviteKeyPrevious });
    if (suppressionHmacs.length === 0) return { kind: 'invalid_email' };
  }

  const nowMs = deps.nowMs();
  const answer = await deps.store.startR1Invitation({
    connectionId,
    assessmentTypeId: request.assessmentTypeId,
    applicationId: request.applicationId,
    candidateExternalId: request.candidateId,
    jobId: request.jobId,
    jobName: request.jobName,
    requestDigest: request.digest,
    candidateName: request.candidateName,
    candidateEmail: request.candidateEmail,
    inviteEmail,
    suppressionHmacs,
    inviteId: (deps.newInviteId ?? randomUUID)(),
    r1Enabled: deps.r1Enabled(),
    now: new Date(nowMs).toISOString(),
  });

  switch (answer.status) {
    case 'ok':
    case 'replay': {
      const id = answer.assessmentId.toLowerCase();
      if (!UUID_RE.test(id)) return { kind: 'refused', code: 'start_failed' };
      return answer.status === 'ok'
        ? { kind: 'started', assessmentId: id, inviteMailBy: answer.inviteMailBy }
        : { kind: 'replay', assessmentId: id, inviteMailBy: answer.inviteMailBy };
    }
    case 'already_assessing':
      return { kind: 'already_assessing' };
    case 'unexpected':
      return { kind: 'refused', code: 'start_failed' };
    default:
      return { kind: 'refused', code: isStartRefusalCode(answer.status) ? answer.status : 'start_failed' };
  }
}

export interface R1BookCancelDeps extends R1CancelDeps {
  store: R1CancelDeps['store'] & Pick<PartnerInvitationStore, 'readAssessmentView'>;
}

/**
 * `first`: the view the route already read to tell the products apart (routes.ts); absent, it is read
 * here. Either way the R1 cancel reads the view exactly as often as before.
 */
export async function cancelR1BookAssessment(
  deps: R1BookCancelDeps,
  connectionId: string,
  assessmentId: string,
  first?: AssessmentViewAnswer,
): Promise<R1CancelOutcome> {
  const read = first ?? await deps.store.readAssessmentView(connectionId, assessmentId);
  if (read.status === 'not_found' || read.status === 'invalid_request') return { kind: 'not_found' };
  if (read.status !== 'ok') throw new Error('ashby_partner_view_unexpected');
  const { assessment, round } = read.view;
  if (assessment.product !== 'r1') return { kind: 'not_found' };
  if (assessment.channel !== 'book') return cancelR1PartnerAssessment(deps, connectionId, assessmentId);
  const settled = settledCancelOutcome(assessment.state);
  if (settled) return settled;

  const outcome = await cancelAssessmentRound(deps, connectionId, assessmentId, round?.id ?? null);
  if (round !== null || outcome.kind !== 'cancelled') return outcome;

  // The invitation is closed now. A booking made in the instant between the read and the close
  // would have a live round of its own: cancel it too (its settle is a no-op on the closed row).
  const after = await deps.store.readAssessmentView(connectionId, assessmentId);
  if (after.status === 'ok' && after.view.round !== null && !TERMINAL_ROUND.has(after.view.round.status)) {
    const late = await cancelAssessmentRound(deps, connectionId, assessmentId, after.view.round.id);
    if (late.kind === 'conflict') return late;
  }
  return outcome;
}
