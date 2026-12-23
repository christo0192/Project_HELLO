/**
 * Who may see R1 records (the queue, a review, a recording, a Meet booking; IMPLEMENTER-RULES C6):
 * exactly the people who could open the candidate's detail page.
 *
 *   admin, interviewer, viewer   any candidate (M056; an interviewer only their own before)
 *   an unknown role              nobody
 *   inactive user                nobody (refused here as well as by `requireAuth`)
 */

import { isOwnerLimited } from '../../rbac.js';

export interface R1StaffActor {
  readonly id: string;
  readonly appRole: 'admin' | 'interviewer' | 'viewer';
  readonly active: boolean;
}

/** Does this actor's role see every candidate? The one rule of lib/rbac.ts: no staff role is limited to its own. */
export function seesEveryCandidate(actor: Pick<R1StaffActor, 'appRole'>): boolean {
  return !isOwnerLimited(actor.appRole);
}

/** May this actor play recordings, any candidate's? No read is needed: no staff role is limited to its own. */
export function staffMayPlayRecordings(actor: R1StaffActor): boolean {
  return actor.active && seesEveryCandidate(actor);
}
