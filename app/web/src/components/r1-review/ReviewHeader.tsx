/**
 * The header of the review page: breadcrumb, title, and the chips that say what this interview is.
 *
 * The breadcrumb goes back to the queue, at the view and page the row was opened from, and the name to
 * the candidate's R1 interview tab.
 *
 * The R1 interview's own status (0156: Selected, Reject pending, Rejected, Borderline) is a plain chip
 * that always says "R1 status:". It lives on the interview and is never the candidate's screening status.
 *
 * A pending rejection can be cancelled from here, after a confirmation, by an admin or an interviewer,
 * whoever sent the round: the API's own rule, so nobody is offered a button that can only answer 403.
 * Cancelling is the safe direction, and it is an audited override. Once the API has said yes the
 * chip and the button go, whether or not the re-read that follows can get through.
 *
 * A round held over Google Meet carries a "Via Meet" chip, and its status chip never talks of a link.
 *
 * Structured Lexy bots: a round with a `structured` block is not a role-play, so its title names the role
 * Lexy said ("Applied AI Engineer interview, Ava"), or "Lexy interview" when there is none, and never the
 * sales role-play. A role-play round's title is exactly as before.
 */
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Button, Dialog, SegmentedControl } from '../design';
import { Tag } from '../design/candidate';
import type { TagTone } from '../design/candidate';
import { api } from '../../api';
import { useIsSharedViewer } from '../../lib/auth';
import { plainErrorText } from '../../lib/api-error-copy';
import { formatRelative } from '../../lib/datetime';
import { r1RecordingStateCopy, attemptLabels } from '../../lib/r1-recording';
import { isMeetRound, r1StatusTone } from '../../lib/r1';
import { ViaMeetTag } from '../r1/ViaMeetTag';
import { readStructuredReview, rejectionPendingUntil, roundStatusWord, shownRoundStatus } from '../../lib/r1-review';
import { R1_OWN_STATUS_PREFIX, r1OwnStatus } from '../../lib/r1-own-status';
import type { R1ReviewAttempt, R1ReviewMark, R1ReviewResponse } from '../../lib/r1-types';
import { ReviewMarkControl } from '../review/ReviewMarkControl';

const nameLink =
  'underline underline-offset-4 hover:text-ink-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]';

/** A chip that names a process state takes its family, as on the candidate Overview. The rest stay neutral. */
function Chip({ tone, children }: { tone?: TagTone; children: ReactNode }) {
  return (
    <li>
      <Tag tone={tone}>{children}</Tag>
    </li>
  );
}

/**
 * A structured round's title lead, or null for a role-play round (whose title is unchanged). Read through
 * `readStructuredReview`, so the title and the tabs agree, and nothing malformed can stop the page.
 */
function structuredTitle(review: R1ReviewResponse): string | null {
  const structured = readStructuredReview(review.structured);
  if (!structured) return null;
  const fallback = typeof review.candidate.role_title === 'string' ? review.candidate.role_title.trim() : '';
  const role = structured.roleName?.trim() || fallback;
  return role ? `${role} interview,` : 'Lexy interview,';
}

function cancelErrorWords(error: unknown): string {
  const code = (error as { message?: unknown } | null)?.message;
  if (code === 'not_pending') return 'This rejection is no longer pending.';
  return plainErrorText(typeof code === 'string' ? code : '');
}

export interface ReviewHeaderProps {
  review: R1ReviewResponse;
  candidateName: string;
  attempt: R1ReviewAttempt | null;
  mayCancelRejection: boolean;
  onSelectAttempt: (sessionId: string) => void;
  onChanged: () => void;
  /** 0171: may mark the round reviewed (the rule of a note). False shows the mark with no button. */
  mayMarkReviewed?: boolean;
  /** The person reading, to say "you". */
  reviewerId?: string | null;
  /** The round's mark after a press, as the API answered it. */
  onReviewMark?: (mark: R1ReviewMark | null) => void;
  /** "Next not reviewed", right after the mark; the page decides whether there is a list to walk. */
  nextNotReviewed?: ReactNode;
}

export function ReviewHeader({
  review,
  candidateName,
  attempt,
  mayCancelRejection,
  onSelectAttempt,
  onChanged,
  mayMarkReviewed = false,
  reviewerId = null,
  onReviewMark,
  nextNotReviewed,
}: ReviewHeaderProps) {
  const { round, candidate, attempts } = review;
  const labels = attemptLabels(attempts);
  const label = attempt ? labels[attempts.indexOf(attempt)] : null;
  const recording = attempt ? r1RecordingStateCopy(attempt.recording) : null;
  const keptUntil = recording?.facts.find((fact) => fact.startsWith('Kept until'));
  const nowMs = Date.now();
  const statusWord = roundStatusWord(round, attempts, nowMs);
  const shownStatus = shownRoundStatus(round, attempts, nowMs);

  // The queue hands over the address it was on. Only a query string is taken from router state.
  const location = useLocation();
  const shared = useIsSharedViewer();
  const listSearch = (location.state as { listSearch?: unknown } | null)?.listSearch;
  const backToQueue = typeof listSearch === 'string' && listSearch.startsWith('?') ? `/interviews${listSearch}` : '/interviews';

  const [cancelledRound, setCancelledRound] = useState<string | null>(null);
  const pending = rejectionPendingUntil(round) !== null && cancelledRound !== round.id;
  // Once the API has said yes to a cancel, the chip says so even if the re-read cannot get through.
  const ownStatus = cancelledRound === round.id && round.status_write === 'pending_reject'
    ? r1OwnStatus({ status_write: 'pending_reject_cancelled' })
    : r1OwnStatus(round);

  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const cancelRejection = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.cancelR1PendingReject(round.id);
      setCancelledRound(round.id);
      setConfirming(false);
      onChanged();
    } catch (failure) {
      setError(cancelErrorWords(failure));
      // It may have changed under us: show the round as it is now.
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <header>
      <nav aria-label="Breadcrumb" className="text-label text-ink-tertiary">
        {/* M039: the queue is outside what a shared viewer may open, so the crumb is plain text for them. */}
        {shared ? 'R1 interviews' : <Link to={backToQueue} className={nameLink}>R1 interviews</Link>}{' '}
        <span aria-hidden="true">/</span> {candidateName}
      </nav>
      <h1 className="mt-1 text-title text-ink">
        {structuredTitle(review) ?? 'Sales Program Advisor role-play,'}{' '}
        <Link to={`/candidates/${candidate.id}?tab=r1`} className={nameLink}>
          {candidateName}
        </Link>
      </h1>

      <ul aria-label="About this interview" className="mt-3 flex flex-wrap items-center gap-2">
        {/* The tone follows the word: "Link open" is an `in_progress` round with no running attempt, so it
            takes that status's tone, and a lapsed link reads Expired, so it takes Expired's. */}
        {round.status !== 'completed' && <Chip tone={r1StatusTone(shownStatus)}>{statusWord}</Chip>}
        {attempt?.ended_at && <Chip>Ended {formatRelative(attempt.ended_at)}</Chip>}
        {candidate.role_title && <Chip>{candidate.role_title}</Chip>}
        {attempts.length === 1 && label && <Chip>{label}</Chip>}
        {attempts.length > 1 && attempt && (
          <li className="min-w-0 max-w-full">
            <SegmentedControl
              size="sm"
              className="flex-wrap"
              ariaLabel="Attempt"
              value={attempt.session_id}
              onChange={onSelectAttempt}
              options={attempts.map((item, index) => ({ value: item.session_id, label: labels[index] }))}
            />
          </li>
        )}
        {recording && (
          <Chip tone={recording.tone}>
            <span className="sr-only">Recording: </span>
            {recording.tag}
            {keptUntil ? ` · ${keptUntil}` : ''}
          </Chip>
        )}
        {/* 0171: one press marks the round reviewed for the team. A mark made before a newer attempt finished
            is stale and reads as not reviewed. Absent on an API that does not answer marks. */}
        {round.review_mark !== undefined && (
          <li>
            <ReviewMarkControl
              mark={round.review_mark && !round.review_mark.stale ? round.review_mark : null}
              canMark={mayMarkReviewed && !shared}
              reviewerId={reviewerId}
              onMark={async () => (await api.markR1Reviewed(round.id)).review_mark}
              onUndo={async () => {
                await api.unmarkR1Reviewed(round.id);
              }}
              onChange={(mark) => onReviewMark?.(mark as R1ReviewMark | null)}
            />
          </li>
        )}
        {nextNotReviewed && <li className="flex items-center">{nextNotReviewed}</li>}
        {round.is_staff_dry_run && <Chip>Staff dry run</Chip>}
        {isMeetRound(round) && (
          <li>
            <ViaMeetTag channel={round.channel} />
          </li>
        )}
        {ownStatus && !pending && <Chip>{R1_OWN_STATUS_PREFIX} {ownStatus.text}</Chip>}
        {pending && ownStatus && (
          <li className="flex items-center gap-2">
            <Tag>{R1_OWN_STATUS_PREFIX} {ownStatus.text}</Tag>
            {mayCancelRejection && !shared && (
              <Button
                ref={cancelRef}
                variant="secondary"
                size="sm"
                onClick={() => {
                  setError(null);
                  setConfirming(true);
                }}
              >
                Cancel rejection
              </Button>
            )}
          </li>
        )}
      </ul>

      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Cancel this pending rejection?"
        description="The R1 interview's status will not become Rejected. The candidate's screening status is not changed either way. The cancellation is recorded as an override of the AI result."
        idPrefix="r1-cancel-rejection"
        returnFocusRef={cancelRef}
        busy={busy}
      >
        {error && (
          <p role="alert" className="mt-3 text-sm text-ink">
            {error}
          </p>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
            Keep it pending
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void cancelRejection()}>
            Cancel the rejection
          </Button>
        </div>
      </Dialog>
    </header>
  );
}
