/**
 * The R1 interview's OWN status (migration 0156; owner 2026-12-03: "R1 would get its own "Selected /
 * Reject pending 24 h / Rejected" stored on the interview, never on the TA status").
 *
 * It is `interview_rounds.status_write`, set by the R1 scorer when automatic R1 status is on. It is
 * never the candidate's screening status, so it is always said with "R1 status:" in front and is drawn
 * as a plain (neutral) chip: never in the words or the colours of the Logsheet's candidate status.
 *
 * Only the decisions automatic R1 status makes get words: Selected, Reject pending, Rejected, and HR's
 * cancel. Borderline (`hold_flag`) is not one: the database records it whether or not the switch is on,
 * and the AI verdict beside it already says Borderline, so it adds nothing here. The records of an effect
 * NOT applied (`flag_off`, `human_review`, `round_not_final`, `decision_blocked`, `pending_reject_dropped`,
 * the historic `cas_lost`) show nothing either, as before.
 */
import { formatDateTime } from './datetime';

export type R1OwnStatusKey = 'selected' | 'reject_pending' | 'rejected' | 'reject_cancelled';

export interface R1OwnStatus {
  key: R1OwnStatusKey;
  /** The words after "R1 status: ". */
  text: string;
}

export const R1_OWN_STATUS_PREFIX = 'R1 status:';

export function r1OwnStatus(
  round: { status_write?: string | null; pending_reject_until?: string | null },
  format: (iso: string) => string = formatDateTime,
): R1OwnStatus | null {
  switch (round.status_write) {
    case 'advanced':
      return { key: 'selected', text: 'Selected' };
    case 'pending_reject':
      return round.pending_reject_until
        ? { key: 'reject_pending', text: `Reject pending until ${format(round.pending_reject_until)}` }
        : { key: 'reject_pending', text: 'Reject pending' };
    case 'rejected':
      return { key: 'rejected', text: 'Rejected' };
    case 'pending_reject_cancelled':
      return { key: 'reject_cancelled', text: 'Reject cancelled by HR' };
    default:
      return null;
  }
}

/** The whole sentence, for a line of text: "R1 status: Selected". */
export function r1OwnStatusLine(status: R1OwnStatus | null): string | null {
  return status ? `${R1_OWN_STATUS_PREFIX} ${status.text}` : null;
}
