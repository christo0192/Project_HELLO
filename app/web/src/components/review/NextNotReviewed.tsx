/**
 * "Next not reviewed →" in a review header, right after the review mark (owner-approved sample,
 * 2026-12-10): one press opens the next one in the list the reviewer came from that nobody has marked
 * reviewed. It is there whether or not the one on screen is marked: a reviewer may skip.
 *
 * With no other one left it gives way to a quiet line and a way back to the list: "All reviewed in this
 * list" when the one on screen is reviewed too, "All others reviewed" when only it is left. All three
 * take the same room (one grid cell, the widest sets it), so nothing beside them moves when a mark
 * changes which one shows. A real link, and no keyboard shortcut: the page's space bar plays the
 * recording, and nothing here should fire while a note is being typed.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../design/cx';

export interface NextNotReviewedTarget {
  to: string;
  state?: unknown;
}

export interface NextNotReviewedProps {
  /** Where the next one is, or null when no other one is left. */
  next: NextNotReviewedTarget | null;
  /** How many others are still not reviewed (said to assistive tech and in the title). */
  others: number;
  /** Whether the one on screen is marked reviewed. */
  currentReviewed: boolean;
  /** The list the reviewer came from. */
  list: NextNotReviewedTarget;
  className?: string;
}

const LINK =
  'whitespace-nowrap text-label font-medium text-ink underline underline-offset-2 hover:text-ink-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] rounded-sm';

export function NextNotReviewed({ next, others, currentReviewed, list, className }: NextNotReviewedProps) {
  const describedBy = useId();
  const showing: 'next' | 'all' | 'only' = next ? 'next' : currentReviewed ? 'all' : 'only';
  const layer = (which: typeof showing) =>
    cx('[grid-area:1/1] inline-flex items-center gap-1.5', showing === which ? undefined : 'invisible');
  const done = (words: string, which: 'all' | 'only') => (
    <span className={layer(which)} aria-hidden={showing === which ? undefined : true} data-next-not-reviewed-done={which}>
      <span className="whitespace-nowrap text-label text-ink-secondary">{words}</span>
      <span aria-hidden="true" className="text-ink-tertiary">·</span>
      <Link to={list.to} state={list.state} className={LINK} tabIndex={showing === which ? undefined : -1}>
        Back to the list
      </Link>
    </span>
  );
  return (
    <span data-next-not-reviewed={showing} className={cx('inline-grid align-middle', className)}>
      <span className={layer('next')} aria-hidden={showing === 'next' ? undefined : true}>
        <Link
          to={next?.to ?? list.to}
          state={next?.state ?? list.state}
          className={LINK}
          tabIndex={showing === 'next' ? undefined : -1}
          aria-describedby={describedBy}
          title={`${others} ${others === 1 ? 'other' : 'others'} not reviewed in this list`}
        >
          Next not reviewed <span aria-hidden="true">→</span>
        </Link>
        <span id={describedBy} hidden>
          {`${others} ${others === 1 ? 'other' : 'others'} not reviewed in this list`}
        </span>
      </span>
      {done('All reviewed in this list', 'all')}
      {done('All others reviewed', 'only')}
    </span>
  );
}
