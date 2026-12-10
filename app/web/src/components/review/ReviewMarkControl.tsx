/**
 * The one-press "Mark reviewed" control (0171), for a phone screening or an R1 round.
 *
 *   not marked  a real button, "Mark reviewed", that marks it for the whole team in one request.
 *   marked      a tick, "Reviewed by you · 10 Dec 2026, 14:32", and "Undo", one request again.
 *
 * Nothing moves when it is pressed: both states sit in one grid cell over an invisible copy of the widest
 * line the marked state can print (`REVIEWED_LINE_GHOST`), so the control keeps the same room, and
 * everything beside or below it stays put. A press while one is on its way does nothing. A failure keeps
 * the state as it was, turns the button to "Try again" and says so politely; every change is announced in
 * a polite live region.
 *
 * Keyboard: a press swaps the button for the other state's, so focus moves to that button (Undo after a
 * mark, Mark reviewed after an undo) instead of falling to the page.
 *
 * Read-only (a staff viewer, a shared viewer): the marked state without Undo, and "Not reviewed" in words.
 * With no mark to show (`mark === undefined`, an older API or a failed read) it renders nothing.
 */
import { useEffect, useRef, useState } from 'react';
import { cx } from '../design/cx';
import { ButtonSpinner } from '../design/Button';
import { REVIEW_WORDS, REVIEWED_LINE_GHOST, reviewedByLine } from '../../lib/review-marks';
import type { ReviewMark } from '../../types';

export interface ReviewMarkControlProps {
  /** The mark, null when unmarked. Undefined: the API did not answer marks, so nothing is shown. */
  mark: ReviewMark | null | undefined;
  /** Admin, or an interviewer who owns the candidate: the rule of a note. */
  canMark: boolean;
  /** The person reading, to say "you". */
  reviewerId: string | null;
  /** Sends the mark; resolves with what the API stored (the first marker's, if someone was first). */
  onMark: () => Promise<ReviewMark>;
  /** Sends the undo. */
  onUndo: () => Promise<void>;
  /** The new state, once the API answered. */
  onChange: (mark: ReviewMark | null) => void;
  className?: string;
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

// Every state sits in the same cell, at its start: the cell is as wide as the widest state can be.
const ROOM = 'col-start-1 row-start-1 inline-flex h-7 items-center justify-self-start gap-1.5 whitespace-nowrap text-label';

export function ReviewMarkControl({ mark, canMark, reviewerId, onMark, onUndo, onChange, className }: ReviewMarkControlProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const markRef = useRef<HTMLButtonElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  // Set by a press that changed the state: the button that replaced the pressed one takes focus.
  const [focusNext, setFocusNext] = useState<'mark' | 'undo' | null>(null);
  useEffect(() => {
    if (!focusNext) return;
    (focusNext === 'undo' ? undoRef : markRef).current?.focus();
    setFocusNext(null);
  }, [focusNext, mark]);

  if (mark === undefined) return null;

  const run = async (marking: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setAnnouncement('');
    try {
      if (marking) {
        const stored = await onMark();
        onChange(stored);
        setFocusNext('undo');
        setAnnouncement(`Marked reviewed. ${reviewedByLine(stored, reviewerId)}.`);
      } else {
        await onUndo();
        onChange(null);
        setFocusNext('mark');
        setAnnouncement('Review mark removed. Not reviewed.');
      }
    } catch {
      setFailed(true);
      setAnnouncement(marking ? REVIEW_WORDS.failed : REVIEW_WORDS.undoFailed);
    } finally {
      setBusy(false);
    }
  };

  const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-1';

  return (
    <span data-review-mark={mark ? 'reviewed' : 'not-reviewed'} className={cx('inline-grid align-middle', className)}>
      {/* The widest line the marked state can print, plus its Undo: holds the room for both states. */}
      <span aria-hidden="true" className={cx(ROOM, 'invisible pl-2 pr-2')}>
        <CheckIcon className="h-4 w-4" />
        {REVIEWED_LINE_GHOST}
        {canMark && <span className="ml-1 font-medium underline">{REVIEW_WORDS.undo}</span>}
      </span>
      {mark ? (
        <span className={cx(ROOM, 'rounded-control bg-ready-soft pl-2 pr-2 text-ink-secondary')}>
          <CheckIcon className="h-4 w-4 shrink-0 text-ready-text" />
          <span data-review-mark-line="">{reviewedByLine(mark, reviewerId)}</span>
          {canMark && (
            <button
              ref={undoRef}
              type="button"
              onClick={() => void run(false)}
              aria-label={failed ? `${REVIEW_WORDS.undoName}, ${REVIEW_WORDS.retry.toLowerCase()}` : REVIEW_WORDS.undoName}
              aria-busy={busy || undefined}
              className={cx('ml-1 rounded-evidence font-medium text-ink underline underline-offset-2 hover:text-ink-secondary', focusRing)}
            >
              {busy ? <ButtonSpinner className="h-3.5 w-3.5" /> : failed ? REVIEW_WORDS.retry : REVIEW_WORDS.undo}
            </button>
          )}
        </span>
      ) : canMark ? (
        <span className={ROOM}>
          <button
            ref={markRef}
            type="button"
            onClick={() => void run(true)}
            aria-label={failed ? `${REVIEW_WORDS.mark}, ${REVIEW_WORDS.retry.toLowerCase()}` : REVIEW_WORDS.mark}
            aria-busy={busy || undefined}
            className={cx(
              'inline-flex h-7 items-center gap-1.5 rounded-control border border-[var(--c-control-border)] bg-[var(--c-surface)] px-2.5 font-medium text-ink',
              'transition-colors duration-hover hover:bg-[var(--c-border-light)]',
              focusRing,
            )}
          >
            {busy ? <ButtonSpinner className="h-3.5 w-3.5" /> : <CheckIcon className="h-4 w-4" />}
            {failed ? REVIEW_WORDS.retry : REVIEW_WORDS.mark}
          </button>
        </span>
      ) : (
        <span className={cx(ROOM, 'text-ink-tertiary')}>{REVIEW_WORDS.notReviewed}</span>
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </span>
  );
}
