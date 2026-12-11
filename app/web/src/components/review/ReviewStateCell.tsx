/**
 * The Candidates list's Review column (owner, 2026-12-11, Variant 1): whether the candidate's latest
 * phone screening was marked reviewed, readable without opening the candidate. Status only, no button.
 *
 *   - reviewed      → "✓ Reviewed", quiet, the green-ink tick; who and when in its title.
 *   - not_reviewed  → "Not reviewed", plain and a little stronger: it is the to-do.
 *   - null          → "—": nothing to review yet (no scored screening, or an appeal keeps it out of use).
 *
 * The text is the state; the tick is decorative.
 */
import { REVIEW_WORDS } from '../../lib/review-marks';
import { REVIEWED_TICK_CLASS, ReviewedTick, ReviewedTickIcon } from './ReviewedTick';
import type { ReviewState } from '../../types';

export function ReviewStateCell({
  state,
  reviewedAt,
  reviewedBy,
  reviewerId,
}: {
  state: ReviewState | null | undefined;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  reviewerId: string | null;
}) {
  if (state === 'reviewed') {
    if (reviewedAt && reviewedBy) {
      return <ReviewedTick mark={{ reviewed_at: reviewedAt, reviewed_by: reviewedBy }} reviewerId={reviewerId} />;
    }
    // Reviewed, but the row does not say by whom: the same look, without the who-and-when line.
    return (
      <span data-reviewed-tick="" className={REVIEWED_TICK_CLASS}>
        <ReviewedTickIcon />
        {REVIEW_WORDS.rowTick}
      </span>
    );
  }
  if (state === 'not_reviewed') {
    return (
      <span data-review-state="not_reviewed" className="whitespace-nowrap text-label font-medium text-ink">
        {REVIEW_WORDS.notReviewed}
      </span>
    );
  }
  return (
    <span data-review-state="none" className="text-[var(--c-ink-secondary)]">
      <span aria-hidden="true">—</span>
      <span className="sr-only">{REVIEW_WORDS.nothingToReview}</span>
    </span>
  );
}
