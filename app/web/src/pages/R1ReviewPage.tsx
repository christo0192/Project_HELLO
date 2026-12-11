/**
 * R1 review: one round, in the stakeholder's format, in HELLO's own look.
 *
 *   /interviews/:roundId?tab=overview|briefing|resume|recording&attempt=n&t=sec
 *
 * The id is an opaque UUID, so the address carries no personal data. `attempt=n` is the attempt's
 * place in the list, from 1: a restart shares its `attempt_number`, so inside the page an attempt is
 * its session. The whole page comes from one read (`GET /api/interview-rounds/:id/review`); a
 * recording's link is minted separately, by the first play. All four panels stay mounted, so a place
 * in the recording survives a look at the scorecard, and a hidden panel pauses the media.
 *
 * Who may read what is the API's decision, and this page shows what it answers. A 403 and a 404 read
 * the same: one plain "not available", which says nothing about whether the round exists. Anything
 * else is an error with Retry. A re-read keeps the page on screen until its answer is in, and one
 * that fails says so with a way to try again: an unchanged page must not read as "nothing new".
 *
 * Type. `type-dense` sets every text on this page one step down the scale (index.css), as on the
 * candidate page (owner, 2026-12-08).
 *
 * Copy. The appeal banner and every recording sentence are the existing ones. Consent, recording,
 * opt-out, appeal and jurisdiction wording is not written here. The two wordings Legal approved on
 * 2026-11-05 ("Consent given at 00:20", the what-if line) are for the phone Review screen and are
 * not used on this page.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { EmptyPanel, ErrorPanel, InlineNotice, RetryButton, Skeleton, SkeletonText } from '../components/design';
import { BriefingPanel } from '../components/r1-review/BriefingPanel';
import { createNoteKeeper } from '../components/r1-review/noteKeeper';
import { OverviewPanel } from '../components/r1-review/OverviewPanel';
import type { TurnTarget } from '../components/r1-review/OverviewPanel';
import { RecordingPanel } from '../components/r1-review/RecordingPanel';
import type { ReviewCue } from '../components/r1-review/RecordingPanel';
import { ResumePanel } from '../components/r1-review/ResumePanel';
import { ReviewHeader } from '../components/r1-review/ReviewHeader';
import { DecisionBlockedBanner } from '../components/talent/CandidateOverviewSections';
import { CandidateShell } from '../components/talent/CandidateShell';
import { candidateDisplayName } from '../components/talent/ResumeReviewBadge';
import { Tabs } from '../components/talent/Tabs';
import { canActOnRound } from '../lib/r1';
import { attemptLabels, r1RecordingStateCopy } from '../lib/r1-recording';
import { attemptParam, cueSecFrom, replacedAssessmentOf, reviewAttemptFrom, reviewTabFrom } from '../lib/r1-review';
import { isStagedAttempt } from '../lib/r1-staged-review';
import { clearReturnTo } from '../lib/return-to';
import { useIsSharedViewer } from '../lib/auth';
import { apiErrorCopy } from '../lib/api-error-copy';
import { NextNotReviewed } from '../components/review/NextNotReviewed';
import { R1_QUEUE_LIST_PAGE_SIZE, R1_QUEUE_MAX_PAGE_SIZE, defaultQueueSort, queuePageFrom, queueSortFrom, queueViewFrom } from '../lib/r1-queue';
import { isReviewId, nextNotReviewed, othersNotReviewed, reviewQueueFrom, withReviewMark, type ReviewQueue } from '../lib/review-queue';
import type { R1ReviewResponse } from '../lib/r1-types';
import type { MeResponse } from '../types';

type Load =
  | { status: 'loading' }
  /** `stale`: the last re-read failed, so this may no longer be how the round stands. */
  | { status: 'ready'; review: R1ReviewResponse; stale: boolean }
  | { status: 'error'; message: string }
  | { status: 'unavailable' };

function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : 0;
}

function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : '';
}

/** Every block at its final size, so the page does not move when the answer lands. */
function ReviewSkeleton() {
  return (
    <div role="status" aria-label="Loading the R1 review">
      <div data-review-skeleton="header" className="space-y-3">
        <Skeleton width="12rem" height={16} radius={3} />
        <Skeleton width="28rem" height={32} radius={4} className="max-w-full" />
        <Skeleton width="24rem" height={22} radius={3} className="max-w-full" />
      </div>
      <div data-review-skeleton="tabs" className="mt-6 h-9 border-b border-line" />
      <div data-review-skeleton="body" className="mt-6 grid gap-6 min-[1180px]:grid-cols-[minmax(0,1fr)_26rem]">
        <Skeleton width="100%" height="26rem" radius={4} />
        <SkeletonText lines={8} gap={12} />
      </div>
    </div>
  );
}

/**
 * The route's element: one page per round. "Next not reviewed" moves between rounds on the same route, and
 * the page's state (the loaded round, the place in the recording, the side tab, notes being typed) belongs
 * to one round, so a new round mounts a new page: it opens loading, never on the round before.
 */
export function R1ReviewRoute() {
  const { roundId = '' } = useParams<{ roundId: string }>();
  return <R1ReviewPage key={roundId} />;
}

export function R1ReviewPage() {
  const { roundId = '' } = useParams<{ roundId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  // A replace drops router state unless it is handed on, and the breadcrumb's way back travels in it.
  const { state: routerState } = useLocation();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [readKey, setReadKey] = useState(0);
  const [me, setMe] = useState<MeResponse | null>(null);
  // M039: a shared viewer reads this page with every tab, and changes nothing.
  const shared = useIsSharedViewer();

  // M039: an R1 review link is a sign-in return-to now; arriving here is its consume point.
  useEffect(clearReturnTo, []);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.getR1Review(roundId))
      .then((review) => {
        if (live) setLoad({ status: 'ready', review, stale: false });
      })
      .catch((error: unknown) => {
        if (!live) return;
        const status = statusOf(error);
        // 400 is an address that can never work, so a Try again would only fail the same way.
        if (status === 400 || status === 403 || status === 404) setLoad({ status: 'unavailable' });
        // A re-read that fails leaves the page as it was, and says so.
        // A shared viewer gets words, never a machine code.
        else setLoad((current) => (current.status === 'ready' ? { ...current, stale: true } : { status: 'error', message: shared ? apiErrorCopy(error) : messageOf(error) }));
      });
    return () => {
      live = false;
    };
  }, [roundId, readKey, shared]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.getMe())
      .then((answer) => {
        if (live) setMe(answer);
      })
      // Nobody is offered a write when who is asking cannot be read.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const reread = useCallback(() => {
    // Last time's notice goes first, so a second failure is news again.
    setLoad((current) => (current.status === 'ready' && current.stale ? { ...current, stale: false } : current));
    setReadKey((key) => key + 1);
  }, []);

  const [tabPress, setTabPress] = useState(0);
  const onTabClick = useCallback((id: string) => {
    if (id === 'recording') setTabPress((press) => press + 1);
  }, []);

  // Above the key on RecordingPanel: another attempt starts clean, but these must not go with the old one.
  const [sideTab, setSideTab] = useState('transcript');
  const [noteKeeper] = useState(createNoteKeeper);

  const [cue, setCue] = useState<ReviewCue | null>(() => {
    const sec = cueSecFrom(searchParams.get('t'));
    return sec === null ? null : { sec, row: null, nonce: 0 };
  });
  const nonceRef = useRef(0);

  const review = load.status === 'ready' ? load.review : null;

  /*
   * "Next not reviewed" (owner-approved sample, 2026-12-10): the next round in the queue's Not reviewed view,
   * in that view's order (the list's sort when the reviewer came from that view, else oldest first).
   * READS: a Next press hands the queue on in router state, so the next page reads nothing for it; the view
   * is read once per page open only when no queue was handed over, or the handed one has no other round left
   * (to check against the list as it is now). That read is one page of 50 (the API's largest): when the
   * reviewer came from the list's "Not reviewed" view, the page holding the list page they came from (the
   * list shows 25 a page), with its sort and its dry-run setting, so the walk follows the list "Back to the
   * list" returns to; otherwise the first page, oldest first. The view's count says how many are on its
   * other pages. Never for a shared viewer, nor on an API that does not answer marks (no `review_mark` on
   * the round, or no `counts` on the view).
   */
  const handedListSearch = (routerState as { listSearch?: unknown } | null)?.listSearch;
  const handedQueue = useMemo(() => (shared ? null : reviewQueueFrom(routerState)), [routerState, shared]);
  const marksAvailable = review !== null && review.round.review_mark !== undefined;
  const queueRead = useMemo(() => {
    const params = new URLSearchParams(typeof handedListSearch === 'string' ? handedListSearch : '');
    if (queueViewFrom(params.get('view')) !== 'to-review') return { sort: defaultQueueSort('to-review'), page: 1, includeDryRuns: false };
    return {
      sort: queueSortFrom(params.get('sort'), 'to-review'),
      // The 50-row page that holds the list's 25-row page: list page n is rows 25(n-1) to 25n-1.
      page: Math.floor(((queuePageFrom(params.get('page')) - 1) * R1_QUEUE_LIST_PAGE_SIZE) / R1_QUEUE_MAX_PAGE_SIZE) + 1,
      includeDryRuns: params.get('dry_runs') === 'include',
    };
  }, [handedListSearch]);
  const handedHasNext = handedQueue !== null && nextNotReviewed(handedQueue, roundId) !== null;
  const needsRead = marksAvailable && !shared && !handedHasNext;
  const [readQueue, setReadQueue] = useState<{ roundId: string; queue: ReviewQueue | null } | null>(null);
  useEffect(() => {
    if (!needsRead) return undefined;
    let live = true;
    Promise.resolve()
      .then(() => api.listR1Queue({ view: 'to-review', ...queueRead, pageSize: R1_QUEUE_MAX_PAGE_SIZE }))
      .then((answer) => {
        if (!live) return;
        // No `counts`: this view is not "Not reviewed" on this API, so there is no list to walk.
        const viewSize = answer.counts?.['to-review'];
        const ids = answer.rounds.map((one) => one.id);
        if (typeof viewSize !== 'number' || !ids.every(isReviewId)) {
          setReadQueue({ roundId, queue: null });
          return;
        }
        // The view's other pages: its count, less the rows on this one.
        const beyond = Math.max(0, viewSize - ids.length);
        setReadQueue({ roundId, queue: { order: ids, open: ids, ...(beyond > 0 ? { beyond } : {}) } });
      })
      .catch(() => {
        if (live) setReadQueue({ roundId, queue: null });
      });
    return () => {
      live = false;
    };
  }, [needsRead, roundId, queueRead]);
  const baseQueue = handedHasNext ? handedQueue : readQueue?.roundId === roundId ? readQueue.queue : null;
  const roundReviewed = Boolean(review?.round.review_mark && !review.round.review_mark.stale);
  const r1Queue = baseQueue && review ? withReviewMark(baseQueue, roundId, roundReviewed) : null;
  const nextRoundId = r1Queue ? nextNotReviewed(r1Queue, roundId) : null;
  const others = r1Queue ? othersNotReviewed(r1Queue, roundId) : { count: 0, atLeast: false };

  const attempts = review?.attempts;
  const assessment = review?.assessment ?? null;
  const attempt = useMemo(
    () => (attempts ? reviewAttemptFrom(searchParams.get('attempt'), attempts, assessment) : null),
    [attempts, assessment, searchParams],
  );

  const recordingDisabled = attempt?.consent_withdrawn === true;
  const requested = reviewTabFrom(searchParams.get('tab'));
  const tab = requested === 'recording' && recordingDisabled ? 'overview' : requested;

  const selectTab = useCallback(
    (next: string) => {
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set('tab', next);
          return params;
        },
        // Switching tabs is not a navigation: Back leaves the review.
        { replace: true, state: routerState },
      );
    },
    [setSearchParams, routerState],
  );

  const selectAttempt = useCallback(
    (sessionId: string) => {
      const place = attemptParam(attempts ?? [], sessionId);
      if (place === null) return;
      setCue(null);
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set('attempt', place);
          params.delete('t');
          return params;
        },
        { replace: true, state: routerState },
      );
    },
    [attempts, setSearchParams, routerState],
  );

  const openTurn = useCallback(
    ({ sessionId, row, sec }: TurnTarget) => {
      const place = attemptParam(attempts ?? [], sessionId);
      if (place === null) return;
      nonceRef.current += 1;
      setCue({ sec, row, nonce: nonceRef.current });
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set('tab', 'recording');
          params.set('attempt', place);
          if (sec === null) params.delete('t');
          else params.set('t', String(sec));
          return params;
        },
        { replace: true, state: routerState },
      );
    },
    [attempts, setSearchParams, routerState],
  );

  if (load.status === 'loading') {
    return (
      <CandidateShell variant="inset" className="type-dense">
        <ReviewSkeleton />
      </CandidateShell>
    );
  }

  if (load.status === 'unavailable') {
    return (
      <CandidateShell variant="inset" className="type-dense">
        <EmptyPanel
          title="This interview is not available."
          hint="It may have been removed, or your role may not include it."
          action={
            shared ? undefined : (
              <Link to="/candidates" className="text-sm text-ink underline underline-offset-2">
                Back to candidates
              </Link>
            )
          }
        />
      </CandidateShell>
    );
  }

  if (load.status === 'error') {
    return (
      <CandidateShell variant="inset" className="type-dense">
        <ErrorPanel
          message={load.message}
          onRetry={() => {
            setLoad({ status: 'loading' });
            reread();
          }}
        />
      </CandidateShell>
    );
  }

  const { review: body } = load;
  const candidateName = candidateDisplayName(body.candidate.name);
  const labels = attemptLabels(body.attempts);
  const mayCancelRejection = !shared && me !== null && canActOnRound(body.round, me.role, me.userId);
  // The API's own rule for a note. An interviewer who reached this page owns the candidate: nobody else gets it.
  const mayAddNotes = !shared && me !== null && me.role !== 'viewer';

  return (
    <CandidateShell variant="inset" className="type-dense">
      <ReviewHeader
        review={body}
        candidateName={candidateName}
        attempt={attempt}
        mayCancelRejection={mayCancelRejection}
        onSelectAttempt={selectAttempt}
        onChanged={reread}
        mayMarkReviewed={mayAddNotes}
        reviewerId={me?.userId ?? null}
        nextNotReviewed={
          r1Queue && marksAvailable && !shared ? (
            <NextNotReviewed
              next={nextRoundId ? { to: `/interviews/${encodeURIComponent(nextRoundId)}`, state: { listSearch: handedListSearch, reviewQueue: r1Queue } } : null}
              others={others.count}
              othersAtLeast={others.atLeast}
              currentOpen={r1Queue.open.includes(roundId)}
              list={{ to: typeof handedListSearch === 'string' && handedListSearch.startsWith('?') ? `/interviews${handedListSearch}` : '/interviews' }}
            />
          ) : null
        }
        onReviewMark={(mark) =>
          setLoad((current) =>
            current.status === 'ready' ? { ...current, review: { ...current.review, round: { ...current.review.round, review_mark: mark } } } : current,
          )}
      />

      {load.stale && (
        <InlineNotice tone="warning" role="alert" className="mt-3" action={<RetryButton onRetry={reread} />}>
          This page could not be refreshed, so it may be out of date.
        </InlineNotice>
      )}
      {body.round.is_staff_dry_run && (
        <p role="note" className="mt-3 rounded-control border border-dashed border-ink-secondary px-3 py-2 text-sm font-medium text-ink">
          Not used for any decision
        </p>
      )}
      {body.round.scores_withheld && <DecisionBlockedBanner />}
      {attempt && recordingDisabled && (
        <InlineNotice tone="neutral" role="none" className="mt-3">
          <span className="block">{r1RecordingStateCopy(attempt.recording).detail}</span>
          {/* With no recording there is no deletion sentence to carry the reason, so this one does, in its words. */}
          <span className="block">
            {attempt.recording.state === 'none' ? 'The transcript is hidden because consent was withdrawn.' : 'The transcript is hidden.'}
          </span>
        </InlineNotice>
      )}

      <Tabs
        className="mt-6"
        ariaLabel="R1 review sections"
        selectedId={tab}
        onSelect={selectTab}
        onTabClick={onTabClick}
        items={[
          {
            id: 'overview',
            label: 'Overview',
            panel: <OverviewPanel review={body} attempt={attempt} candidateName={candidateName} onOpenTurn={openTurn} onCheckAgain={reread} />,
          },
          {
            id: 'briefing',
            label: 'Briefing',
            panel: <BriefingPanel rubric={body.rubric} attempt={attempt} staged={isStagedAttempt(body.call_maps, attempt?.session_id)} />,
          },
          { id: 'resume', label: 'Resume', panel: <ResumePanel candidate={body.candidate} /> },
          {
            id: 'recording',
            label: 'Recording',
            disabled: recordingDisabled,
            panel:
              attempt && !recordingDisabled ? (
                <RecordingPanel
                  key={attempt.session_id}
                  roundId={body.round.id}
                  candidateId={body.round.candidate_id}
                  attempt={attempt}
                  attemptLabel={labels[body.attempts.indexOf(attempt)]}
                  candidateName={candidateName}
                  assessment={replacedAssessmentOf(body, attempt) ?? assessment}
                  events={body.events}
                  callMaps={body.call_maps}
                  scoresWithheld={body.round.scores_withheld}
                  active={tab === 'recording'}
                  cue={cue}
                  tabPress={tabPress}
                  reviewerId={me?.userId ?? null}
                  mayAddNotes={mayAddNotes}
                  sideTab={sideTab}
                  onSideTab={setSideTab}
                  noteKeeper={noteKeeper}
                  onNeedRefresh={reread}
                />
              ) : (
                <EmptyPanel title="There is no recording yet." />
              ),
          },
        ]}
      />
    </CandidateShell>
  );
}
