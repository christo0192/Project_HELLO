/**
 * Integrity: the R1 Meet integrity observations of a round (M044), for staff only. The page draws this
 * tab only when the read has something to show, and never for a shared viewer.
 *
 * Per attempt: its coverage in plain lines, then its observations oldest first, each a card
 * (`IntegrityFlagCard`). The list is an `<ol>` of `<article>`s, each named by its heading. An attempt
 * whose checks did not run at all (R32 `never_connected`, nothing flagged, no check after the call) gets
 * one plain line under its name instead, with no coverage, frames or decision; it counts no observation.
 *
 * Observations describe behaviour, not misconduct, and nothing here changes the candidate's status or
 * score. The page says both, once, at the top. Colours stay neutral.
 */
import { useId } from 'react';
import { EmptyPanel, InlineNotice, RetryButton, Skeleton, SkeletonText } from '../design';
import { INTEGRITY_NOT_RUN_TEXT, integrityChecksDidNotRun, integrityHealthLines } from '../../lib/r1-integrity';
import type { IntegrityAttempt, IntegrityRead, IntegrityReview } from '../../lib/r1-integrity';
import { isPlayableState, viewState } from '../../lib/r1-recording';
import type { R1ReviewAttempt } from '../../lib/r1-types';
import { IntegrityFlagCard } from './IntegrityFlagCard';

export type IntegrityLoad = { status: 'loading' } | { status: 'error' } | { status: 'ready'; read: IntegrityRead };

export const INTEGRITY_GUIDANCE =
  'Automatic observations of camera and audio. They describe behaviour, not misconduct. Watch each moment before deciding.';
export const INTEGRITY_NO_STATUS_CHANGE = 'Nothing on this tab changes the candidate’s status or score.';
export const INTEGRITY_CALIBRATING_NOTE =
  'Calibrating: the limits for that check are still being tuned, so read it with extra care.';

export interface IntegrityPanelProps {
  roundId: string;
  load: IntegrityLoad;
  /** The last re-read failed: what is shown may be out of date (said as the review says it of itself). */
  stale?: boolean;
  /** The review's attempts, for their names and whether their recording can play. */
  attempts: readonly R1ReviewAttempt[];
  /** `attemptLabels(attempts)`, in the same order. */
  labels: readonly string[];
  onRetry: () => void;
  onPlay: (sessionId: string, sec: number, estimated: boolean) => void;
  onReviewSaved: (flagId: string, review: IntegrityReview) => void;
  announce: (text: string) => void;
}

/** Why an attempt's moments cannot be played, or null when they can. */
function playBlockedFor(attempt: R1ReviewAttempt | undefined): string | null {
  if (!attempt) return 'The recording of this attempt is not on this page.';
  if (attempt.consent_withdrawn) return 'The recording is not available: consent was withdrawn.';
  if (!isPlayableState(viewState(attempt.recording))) return 'The recording is not available.';
  return null;
}

function AttemptSection({
  roundId,
  entry,
  attempt,
  label,
  canReview,
  onPlay,
  onReviewSaved,
  onRefresh,
  announce,
}: {
  roundId: string;
  entry: IntegrityAttempt;
  attempt: R1ReviewAttempt | undefined;
  label: string;
  canReview: boolean;
  onPlay: IntegrityPanelProps['onPlay'];
  onReviewSaved: IntegrityPanelProps['onReviewSaved'];
  onRefresh: () => void;
  announce: IntegrityPanelProps['announce'];
}) {
  const durationMs = attempt?.recording.duration_ms ?? null;
  const headingId = useId();
  if (integrityChecksDidNotRun(entry)) {
    // R32: the checks never ran here. One plain line under the attempt's name, and nothing to act on.
    return (
      <section aria-labelledby={headingId} className="space-y-3" data-integrity-not-run="">
        <div className="border-b border-line pb-2">
          <h2 id={headingId} className="text-section text-ink">
            {label}
          </h2>
        </div>
        <p className="text-sm text-ink-secondary">{INTEGRITY_NOT_RUN_TEXT}</p>
      </section>
    );
  }
  const counted = entry.flags.filter((flag) => !flag.excluded).length;
  const notCounted = entry.flags.length - counted;
  const summary =
    entry.flags.length === 0
      ? 'Nothing was flagged in this attempt.'
      : `${counted} ${counted === 1 ? 'observation' : 'observations'}${notCounted > 0 ? `, and ${notCounted} not counted` : ''}.`;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b border-line pb-2">
        <h2 id={headingId} className="text-section text-ink">
          {label}
        </h2>
        <span className="text-meta text-ink-secondary">{summary}</span>
      </div>
      <ul className="space-y-0.5 text-sm text-ink-secondary" aria-label={`Coverage of ${label}`}>
        {integrityHealthLines(entry.health).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {entry.flags.length > 0 && (
        <ol className="space-y-3" aria-label={`Observations in ${label}, oldest first`}>
          {entry.flags.map((flag) => (
            <li key={flag.flag_id}>
              <IntegrityFlagCard
                roundId={roundId}
                sessionId={entry.session_id}
                flag={flag}
                canReview={canReview}
                playBlocked={playBlockedFor(attempt)}
                recordingSec={durationMs !== null && durationMs > 0 ? durationMs / 1000 : null}
                onPlay={onPlay}
                onReviewSaved={onReviewSaved}
                onRefresh={onRefresh}
                announce={announce}
              />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function IntegrityPanel({ roundId, load, stale = false, attempts, labels, onRetry, onPlay, onReviewSaved, announce }: IntegrityPanelProps) {
  if (load.status === 'loading') {
    return (
      <div role="status" aria-label="Loading the integrity observations" className="space-y-4">
        <Skeleton width="32rem" height={16} radius={3} className="max-w-full" />
        <SkeletonText lines={6} gap={12} />
      </div>
    );
  }
  if (load.status === 'error') {
    return (
      <InlineNotice tone="warning" role="alert" action={<RetryButton onRetry={onRetry} />}>
        The integrity observations could not be loaded.
      </InlineNotice>
    );
  }
  const { read } = load;
  if (read.state === 'malformed') {
    return (
      <InlineNotice tone="neutral" role="status" action={<RetryButton onRetry={onRetry} />}>
        The integrity observations could not be read, so none are shown rather than an incomplete list.
      </InlineNotice>
    );
  }
  const shown = read.state === 'ready' ? read.attempts.filter((entry) => entry.health !== null || entry.flags.length > 0) : [];
  if (shown.length === 0) return <EmptyPanel title="Nothing was observed in this interview." />;

  const calibrating = shown.some((entry) => entry.flags.some((flag) => flag.calibrating));
  // The guidance is about moments to watch and decide on: said only when an attempt has something to review.
  const reviewable = shown.some((entry) => !integrityChecksDidNotRun(entry));
  const canReview = read.state === 'ready' && read.can_review;
  // The review's order: the order the attempts started in. One the review does not list goes last.
  const place = (sessionId: string) => {
    const index = attempts.findIndex((attempt) => attempt.session_id === sessionId);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const ordered = [...shown].sort((a, b) => place(a.session_id) - place(b.session_id));

  return (
    <div className="space-y-6" data-integrity-panel="">
      {stale && (
        <InlineNotice tone="warning" role="alert" action={<RetryButton onRetry={onRetry} />}>
          The integrity observations could not be refreshed, so they may be out of date.
        </InlineNotice>
      )}
      {reviewable && (
        <div className="space-y-1">
          <p className="text-sm text-ink">{INTEGRITY_GUIDANCE}</p>
          <p className="text-sm text-ink-secondary">{INTEGRITY_NO_STATUS_CHANGE}</p>
          {calibrating && <p className="text-meta text-ink-secondary">{INTEGRITY_CALIBRATING_NOTE}</p>}
        </div>
      )}
      {ordered.map((entry) => {
        const index = attempts.findIndex((attempt) => attempt.session_id === entry.session_id);
        return (
          <AttemptSection
            key={entry.session_id}
            roundId={roundId}
            entry={entry}
            attempt={index < 0 ? undefined : attempts[index]}
            label={index < 0 ? 'Another attempt' : (labels[index] ?? 'Attempt')}
            canReview={canReview}
            onPlay={onPlay}
            onReviewSaved={onReviewSaved}
            onRefresh={onRetry}
            announce={announce}
          />
        );
      })}
    </div>
  );
}
