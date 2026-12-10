/**
 * R1 review: one round, in the stakeholder's format, in HELLO's own look.
 *
 *   /interviews/:roundId?tab=overview|briefing|resume|recording|integrity&attempt=n&t=sec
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
 * Integrity (M044, staff only). A second read (`GET /api/interview-rounds/:id/integrity`) runs beside the
 * review for staff, never for a shared viewer. The tab is drawn only when that read has an attempt with
 * coverage or an observation, or when it failed and can be tried again; a route the API does not have yet
 * draws nothing. It also names the transcript turns that are an integrity line or a held reply, which the
 * transcript labels. "Play from" on an observation opens the recording three seconds before its moment and
 * plays; the page's one polite live region says so, as it says a saved decision.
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
import { IntegrityPanel } from '../components/r1-review/IntegrityPanel';
import type { IntegrityLoad } from '../components/r1-review/IntegrityPanel';
import { RecordingPanel } from '../components/r1-review/RecordingPanel';
import type { ReviewCue } from '../components/r1-review/RecordingPanel';
import { ResumePanel } from '../components/r1-review/ResumePanel';
import { ReviewHeader } from '../components/r1-review/ReviewHeader';
import { DecisionBlockedBanner } from '../components/talent/CandidateOverviewSections';
import { CandidateShell } from '../components/talent/CandidateShell';
import { candidateDisplayName } from '../components/talent/ResumeReviewBadge';
import { Tabs } from '../components/talent/Tabs';
import { canActOnRound } from '../lib/r1';
import { integrityHasContent, integrityReadIsAbsent } from '../lib/r1-integrity';
import type { IntegrityReview } from '../lib/r1-integrity';
import { attemptLabels, clockText, r1RecordingStateCopy } from '../lib/r1-recording';
import { attemptParam, cueSecFrom, replacedAssessmentOf, reviewAttemptFrom, reviewTabFrom } from '../lib/r1-review';
import { isStagedAttempt } from '../lib/r1-staged-review';
import { clearReturnTo } from '../lib/return-to';
import { useIsSharedViewer } from '../lib/auth';
import { apiErrorCopy } from '../lib/api-error-copy';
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

  // M044: the integrity read, for staff only. A shared viewer's page never asks (the route is not on
  // their allow-list), so nothing about it can reach them.
  const [integrity, setIntegrity] = useState<IntegrityLoad>({ status: 'loading' });
  const [integrityKey, setIntegrityKey] = useState(0);
  useEffect(() => {
    if (shared) return undefined;
    let live = true;
    Promise.resolve()
      .then(() => api.getR1Integrity(roundId))
      .then((read) => {
        if (live) setIntegrity({ status: 'ready', read });
      })
      .catch((error: unknown) => {
        if (!live) return;
        // A route the API does not have yet, or a round this person cannot read: no tab.
        setIntegrity(integrityReadIsAbsent(error) ? { status: 'ready', read: { state: 'absent' } } : { status: 'error' });
      });
    return () => {
      live = false;
    };
  }, [roundId, shared, readKey, integrityKey]);

  const rereadIntegrity = useCallback(() => {
    setIntegrity({ status: 'loading' });
    setIntegrityKey((key) => key + 1);
  }, []);

  const onIntegrityReview = useCallback((flagId: string, saved: IntegrityReview) => {
    setIntegrity((current) => {
      if (current.status !== 'ready' || current.read.state !== 'ready') return current;
      const attempts = current.read.attempts.map((entry) => ({
        ...entry,
        flags: entry.flags.map((flag) => (flag.flag_id === flagId ? { ...flag, review: saved } : flag)),
      }));
      return { status: 'ready', read: { ...current.read, attempts } };
    });
  }, []);

  // One polite region for the page: what "Play from" did, and a saved decision. It sits outside the tabs,
  // so it still speaks once the Recording tab has replaced Integrity on screen.
  const [announcement, setAnnouncement] = useState({ text: '', n: 0 });
  const announce = useCallback((text: string) => setAnnouncement((current) => ({ text, n: current.n + 1 })), []);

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
  const attempts = review?.attempts;
  const assessment = review?.assessment ?? null;
  const attempt = useMemo(
    () => (attempts ? reviewAttemptFrom(searchParams.get('attempt'), attempts, assessment) : null),
    [attempts, assessment, searchParams],
  );

  const recordingDisabled = attempt?.consent_withdrawn === true;
  const requested = reviewTabFrom(searchParams.get('tab'), !shared);
  // Shown when there is something to show, or a failed read to try again; while the first read is out it
  // is drawn only for an address that asked for it.
  const integrityTab =
    !shared &&
    (integrity.status === 'error' ||
      (integrity.status === 'ready' && integrityHasContent(integrity.read)) ||
      (integrity.status === 'loading' && requested === 'integrity'));
  const tab =
    (requested === 'recording' && recordingDisabled) || (requested === 'integrity' && !integrityTab) ? 'overview' : requested;

  const integrityTurns = useMemo(() => {
    if (shared || integrity.status !== 'ready' || integrity.read.state !== 'ready' || !attempt) return undefined;
    const entry = integrity.read.attempts.find((item) => item.session_id === attempt.session_id);
    return entry && entry.integrity_turn_indexes.length > 0 ? new Set(entry.integrity_turn_indexes) : undefined;
  }, [attempt, integrity, shared]);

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

  /** "Play from" on an observation: the Recording tab of its attempt, from there, playing. */
  const playMoment = useCallback(
    (sessionId: string, sec: number, estimated: boolean) => {
      const place = attemptParam(attempts ?? [], sessionId);
      if (place === null) return;
      nonceRef.current += 1;
      setCue({ sec, row: null, nonce: nonceRef.current, play: true });
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          params.set('tab', 'recording');
          params.set('attempt', place);
          params.set('t', String(Math.round(sec * 1000) / 1000));
          return params;
        },
        { replace: true, state: routerState },
      );
      announce(`Playing from ${estimated ? 'about ' : ''}${clockText(sec)}`);
    },
    [announce, attempts, setSearchParams, routerState],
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
                  integrityTurns={integrityTurns}
                />
              ) : (
                <EmptyPanel title="There is no recording yet." />
              ),
          },
          ...(integrityTab
            ? [
                {
                  id: 'integrity',
                  label: 'Integrity',
                  panel: (
                    <IntegrityPanel
                      roundId={body.round.id}
                      load={integrity}
                      attempts={body.attempts}
                      labels={labels}
                      onRetry={rereadIntegrity}
                      onPlay={playMoment}
                      onReviewSaved={onIntegrityReview}
                      announce={announce}
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
      {!shared && (
        <div role="status" aria-live="polite" className="sr-only" data-review-announcer="">
          {announcement.text && <span key={announcement.n}>{announcement.text}</span>}
        </div>
      )}
    </CandidateShell>
  );
}
