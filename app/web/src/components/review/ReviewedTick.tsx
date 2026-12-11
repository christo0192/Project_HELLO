/**
 * The quiet "✓ Reviewed" a list row carries (0171), with who and when in its title and its accessible
 * name. Nothing for a row with no mark. The R1 list puts it beside the name; the Candidates list puts it
 * in its Review column (`ReviewStateCell`).
 */
import { REVIEW_WORDS, reviewedByLine } from '../../lib/review-marks';
import { cx } from '../design/cx';
import type { ReviewMark } from '../../types';

/** The tick alone: decorative, in the green ink every reviewed mark uses. */
export function ReviewedTickIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-3.5 w-3.5 text-ready-text">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

/** The tick and the word, in the quiet ink, as one inline piece. */
export const REVIEWED_TICK_CLASS = 'inline-flex items-center gap-1 whitespace-nowrap text-label font-normal text-ink-secondary';

export function ReviewedTick({ mark, reviewerId, className }: { mark: ReviewMark | null | undefined; reviewerId: string | null; className?: string }) {
  if (!mark) return null;
  const line = reviewedByLine(mark, reviewerId);
  return (
    <span data-reviewed-tick="" title={line} className={cx(REVIEWED_TICK_CLASS, className)}>
      <ReviewedTickIcon />
      <span aria-hidden="true">{REVIEW_WORDS.rowTick}</span>
      <span className="sr-only">{line}</span>
    </span>
  );
}
