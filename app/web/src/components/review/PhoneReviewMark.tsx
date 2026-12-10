/**
 * The candidate page's "Mark reviewed" (0171). It acts on the session under review: the session of the
 * latest phone scorecard (`latestScreeningAssessment`), which is exactly the one the Candidates list judges,
 * so a candidate the list calls "Not reviewed" is marked here in one press and the list then calls it
 * "Reviewed". That session can be one the picker cannot show (an expired session the partial-scoring
 * sweep scored). When the reader moves the session picker, the control follows the picker. With no phone
 * scorecard it acts on the newest completed screening. It sits in the header line right after the status.
 *
 * Shown only when the API answered marks for the page's sessions (`review_mark` on them); an older API, or a
 * failed marks read, shows nothing. A viewer and a shared viewer see the mark with no button.
 */
import { api } from '../../api';
import { ReviewMarkControl } from './ReviewMarkControl';
import { sessionToMark, sessionsCarryReviewMark } from '../../lib/review-marks';
import type { ReviewMark, Session } from '../../types';

export interface PhoneReviewMarkProps {
  sessions: readonly Session[];
  /** The session the reader chose in the picker; null until they choose one. */
  sessionId: string | null;
  /** The session under review: the latest phone scorecard's. */
  defaultSessionId?: string | null;
  reviewerId: string | null;
  canMark: boolean;
  onChange: (sessionId: string, mark: ReviewMark | null) => void;
  className?: string;
}

export function PhoneReviewMark({ sessions, sessionId, defaultSessionId = null, reviewerId, canMark, onChange, className }: PhoneReviewMarkProps) {
  if (!sessionsCarryReviewMark(sessions)) return null;
  const session = sessionToMark(sessions, sessionId, defaultSessionId);
  if (!session) return null;
  const id = session.id;
  return (
    <ReviewMarkControl
      key={id}
      mark={session.review_mark ?? null}
      canMark={canMark}
      reviewerId={reviewerId}
      onMark={async () => (await api.markPhoneReviewed(id)).review_mark}
      onUndo={async () => {
        await api.unmarkPhoneReviewed(id);
      }}
      onChange={(mark) => onChange(id, mark)}
      className={className}
    />
  );
}
