/**
 * ashby-partner/products/phone.ts — Christy's AI phone screening as an Ashby partner assessment
 * (migration 0213).
 *
 * STARTING IT NEVER CALLS ANYONE. The Ashby stage move (Hello Christy, or New Lead with cold calling on)
 * stays the only thing that makes Christy call. `assessment.start` only starts reporting: it never dials,
 * imports, creates a candidate, or changes an engagement, a routing lane, a switch, a dial limit, the
 * calling window or consent.
 *
 * START. The API has already checked that the type is this connection's, active, `phone`, and that the
 * phone product is on (the env list and the connection's own list), that the connection is the HOME one
 * and that the update switch is on (routes.ts), and Ashby's application status. Then ONE call,
 * `partner_start_phone_assessment`, with the three Ashby ids, the job name and the phone replay key
 * (schemas.ts `phoneDigest`): the candidate's name and email are parsed and DROPPED here, never passed
 * on, stored or hashed. Its answer:
 *   ok / replay       -> 200 with the id; the inline status is exactly what the first computed view
 *                        says (view-phone.ts). A start whose application is not imported yet says
 *                        "Waiting for Christy" without another read; otherwise the view is read once.
 *   already_assessing -> 409
 *   a refusal         -> 422 with PHONE_START_REFUSAL_MESSAGES (an unknown answer: `start_failed`).
 * Nothing here logs.
 *
 * CANCEL. `partner_cancel_phone_assessment`, ONE transaction: an assessment already settled answers as
 * R1 does (cancelled again, or finished); otherwise it is settled `cancelled` / `cancelled_in_ashby` and
 * Christy is stopped for this application: a waiting cycle is cancelled now, a live call is NEVER cut
 * (the reconcile pass stops it once it is waiting again), and an application not imported yet is stopped
 * when it arrives. A result already in: `finished`, nothing touched. Cancel is the safe direction: it is
 * not gated on the phone product or the update switch.
 *
 * CALL NOW (CHRISTY) (0214). The one exception to "starting it never calls anyone": for a Call now type
 * (the API has checked its switch) an `ok` or `replay` start is followed by ONE
 * `partner_press_call_now`, which moves the application's waiting call to the front of the queue when
 * every rule allows (or records why not). It never dials, creates a cycle or books a call; the due loop
 * and `admit_phone_attempt` still decide the call. A failed press changes nothing the start answered:
 * the 60 s reconcile presses again.
 */

import type { PhoneStartRefusalCode } from '../errors.js';
import { isPhoneStartRefusalCode } from '../errors.js';
import type { StartRequest } from '../schemas.js';
import type { PartnerRouteStore } from '../store.js';
import type { AshbyDataValue } from '../view.js';
import { ashbyPhoneStartStatus, ashbyPhoneWaitingStatus } from '../view-phone.js';
import type { R1CancelOutcome } from './r1.js';

export interface PhoneStartDeps {
  store: Pick<PartnerRouteStore, 'startPhoneAssessment' | 'readAssessmentView' | 'pressCallNow'>;
  nowMs: () => number;
}

export type PhoneStartOutcome =
  | { kind: 'started' | 'replay'; assessmentId: string; inlineStatus: AshbyDataValue }
  | { kind: 'already_assessing' }
  | { kind: 'refused'; code: PhoneStartRefusalCode };

/** The status the first computed view shows for this assessment; "Waiting for Christy" if unknown. */
async function inlineStatusOf(
  deps: PhoneStartDeps,
  connectionId: string,
  assessmentId: string,
  attached: boolean,
  replay: boolean,
): Promise<AshbyDataValue> {
  // Fresh and not imported: not linked and not late, which the view words "Waiting for Christy".
  if (!attached && !replay) return ashbyPhoneWaitingStatus();
  try {
    const read = await deps.store.readAssessmentView(connectionId, assessmentId);
    if (read.status === 'ok') return ashbyPhoneStartStatus(read.view) ?? ashbyPhoneWaitingStatus();
  } catch {
    // The start is committed; the update sender corrects the status on its first pass.
  }
  return ashbyPhoneWaitingStatus();
}

export async function startPhoneAssessment(
  deps: PhoneStartDeps,
  connectionId: string,
  request: StartRequest,
  opts: { callNow?: boolean } = {},
): Promise<PhoneStartOutcome> {
  const answer = await deps.store.startPhoneAssessment({
    connectionId,
    assessmentTypeId: request.assessmentTypeId,
    applicationId: request.applicationId,
    candidateExternalId: request.candidateId,
    jobId: request.jobId,
    jobName: request.jobName,
    requestDigest: request.phoneDigest,
    now: new Date(deps.nowMs()).toISOString(),
  });
  switch (answer.status) {
    case 'ok':
    case 'replay': {
      const replay = answer.status === 'replay';
      if (opts.callNow === true && deps.store.pressCallNow !== undefined) {
        try {
          await deps.store.pressCallNow(connectionId, answer.assessmentId, new Date(deps.nowMs()).toISOString());
        } catch {
          // The start is committed; the call-now reconcile presses again within a minute.
        }
      }
      const inlineStatus = await inlineStatusOf(deps, connectionId, answer.assessmentId, answer.attached, replay);
      return { kind: replay ? 'replay' : 'started', assessmentId: answer.assessmentId, inlineStatus };
    }
    case 'already_assessing':
      return { kind: 'already_assessing' };
    case 'unexpected':
      return { kind: 'refused', code: 'start_failed' };
    default:
      return { kind: 'refused', code: isPhoneStartRefusalCode(answer.status) ? answer.status : 'start_failed' };
  }
}

export interface PhoneCancelDeps {
  store: Pick<PartnerRouteStore, 'cancelPhoneAssessment'>;
  nowMs: () => number;
}

/** The same closed outcomes as the R1 cancel, so the route answers both products alike. */
export async function cancelPhonePartnerAssessment(
  deps: PhoneCancelDeps,
  connectionId: string,
  assessmentId: string,
): Promise<R1CancelOutcome> {
  const answer = await deps.store.cancelPhoneAssessment(connectionId, assessmentId, new Date(deps.nowMs()).toISOString());
  switch (answer.status) {
    case 'cancelled':
      return { kind: 'cancelled' };
    case 'finished':
      return { kind: 'finished' };
    case 'not_found':
    case 'invalid_request':
      return { kind: 'not_found' };
    default:
      throw new Error('ashby_partner_phone_cancel_unexpected');
  }
}
