/**
 * The candidate page's "Mark reviewed" (0171), for the phone screening on screen: the session the Phone
 * screening tab's picker shows (the latest by default). It sits in the header line right after the status.
 *
 * Shown only when the API answered marks for the page's sessions (`review_mark` on them); an older API, or a
 * failed marks read, shows nothing. A viewer and a shared viewer see the mark with no button.
 */
import { api } from '../../api';
import { ReviewMarkControl } from './ReviewMarkControl';
import { reviewableSessions, sessionsCarryReviewMark } from '../../lib/review-marks';
import type { ReviewMark, Session } from '../../types';

export interface PhoneReviewMarkProps {
  sessions: readonly Session[];
  /** The session on screen; null until the tab has said, then the latest one. */
  sessionId: string | null;
  reviewerId: string | null;
  canMark: boolean;
  onChange: (sessionId: string, mark: ReviewMark | null) => void;
  className?: string;
}

export function PhoneReviewMark({ sessions, sessionId, reviewerId, canMark, onChange, className }: PhoneReviewMarkProps) {
  if (!sessionsCarryReviewMark(sessions)) return null;
  const choices = reviewableSessions(sessions);
  const session = choices.find((candidate) => candidate.id === sessionId) ?? choices[0];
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
