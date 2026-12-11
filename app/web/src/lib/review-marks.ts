/**
 * Reviewed / Not reviewed (0171): every word the review marks say, in one place, so the owner can rename
 * them here. A mark is the team's, not a person's: one per phone screening or R1 round, with who and when.
 *
 * HELLO holds no staff names (0016), so the marker is "you" or a short id, as a note's author is
 * (`noteAuthor`).
 */
import { formatDateTime } from './datetime';
import { noteAuthor } from './r1-review';
import type { ReviewMark, ReviewState, Session } from '../types';

export const REVIEW_WORDS = {
  /** The list control's label, and its three choices. */
  filterLabel: 'Review:',
  all: 'All',
  notReviewed: 'Not reviewed',
  reviewed: 'Reviewed',
  /** The one-press control and its accessible names. */
  mark: 'Mark reviewed',
  undo: 'Undo',
  undoName: 'Undo review mark',
  retry: 'Try again',
  failed: 'The review mark was not saved. Try again.',
  undoFailed: 'The review mark was not removed. Try again.',
  /** The quiet tick a list row carries. */
  rowTick: 'Reviewed',
  /** The Candidates list's column: its header, and what a screen reader hears for its "—". */
  column: 'Review',
  nothingToReview: 'Nothing to review yet',
} as const;

/** The list filter's choices, in the order the control prints them. `all` filters nothing. */
export type ReviewFilter = 'all' | ReviewState;

/** "you" or "Reviewer 5f3a": the marker, as a note's author is said, in the middle of a sentence. */
export function reviewerWords(reviewedBy: string, reviewerId: string | null): string {
  const who = noteAuthor(reviewedBy, reviewerId);
  return who === 'You' ? 'you' : who;
}

/** "Reviewed by you · 10 Dec 2026, 14:32". */
export function reviewedByLine(mark: ReviewMark, reviewerId: string | null): string {
  return `Reviewed by ${reviewerWords(mark.reviewed_by, reviewerId)} · ${formatDateTime(mark.reviewed_at)}`;
}

/**
 * The widest the reviewed line can be, rendered invisibly under both states so pressing the control moves
 * nothing beside it. An id is shown by its first four characters, and the date always prints the same
 * number of characters but for the day and the month's name.
 */
export const REVIEWED_LINE_GHOST = 'Reviewed by Reviewer 0000 · 00 Sept 0000, 00:00';

/** Did the API answer marks for these list rows? Present on every row or on none (0171). */
export function rowsCarryReviewState(rows: ReadonlyArray<object>): boolean {
  return rows.length > 0 && rows.every((row) => 'review_state' in row);
}

/** The phone screenings the Phone screening tab can show, newest first: completed, not R1. */
export function reviewableSessions(sessions: readonly Session[]): Session[] {
  return sessions.filter((session) => session.status === 'completed' && session.interview_round_id == null);
}

/** Did the API answer marks for these sessions? Present on every session or on none. */
export function sessionsCarryReviewMark(sessions: readonly Session[]): boolean {
  return sessions.length > 0 && sessions.every((session) => 'review_mark' in session);
}

/**
 * The session the candidate page's review mark acts on (0171): the reader's pick in the session picker;
 * else the session under review, the latest phone scorecard's (what the Candidates list judges); else the
 * newest completed screening. Never an R1 session.
 */
export function sessionToMark(sessions: readonly Session[], picked: string | null, underReview: string | null): Session | null {
  const phone = sessions.filter((session) => session.interview_round_id == null);
  return (
    (picked ? phone.find((session) => session.id === picked) : undefined)
    ?? (underReview ? phone.find((session) => session.id === underReview) : undefined)
    ?? reviewableSessions(sessions)[0]
    ?? null
  );
}
