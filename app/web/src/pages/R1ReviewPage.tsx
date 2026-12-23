/**
 * R1 review: one round, in the stakeholder's format, in HIKU's own look.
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
 * Cache (M045 S14, lib/query/r1.ts). The review and the integrity read are audited, so each is read once
 * on every visit, as today, and never prefetched or read again on focus; a revisit paints the answer held
 * from the last visit at once while that one read runs (a failed read then says the page may be out of
 * date, as a failed re-read does). Nothing reads them behind the page's back: no read here has a cache
 * observer, so no other page's invalidation can cost an audit row. A refused or missing round is
 * forgotten. A mark, a cancelled rejection and a saved decision update the held answer and mark what the
 * R1 list, the candidate and the Dashboard show as stale.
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
 * Structured Lexy bots (design v3, 1.3). A round tied to or run on a structured interview bot carries a
 * `structured` block. Once it has a result (a verdict, cut short, or not scored) Overview shows that
 * result (`StructuredResult`) instead of the role-play scorecard, and the Briefing tab, which describes
 * the role-play, is not drawn. Before a result, Overview says where the round stands as for any round. A
 * round without the block (every role-play round) is exactly as before.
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
import { StructuredResult } from '../components/r1-review/StructuredResult';
import { DecisionBlockedBanner } from '../components/talent/CandidateOverviewSections';
import { CandidateShell } from '../components/talent/CandidateShell';
import { candidateDisplayName } from '../components/talent/ResumeReviewBadge';
import { Tabs } from '../components/talent/Tabs';
import { canActOnRound } from '../lib/r1';
import { hasFullAccess } from '../lib/roles';
import { integrityHasContent, integrityReadIsAbsent } from '../lib/r1-integrity';
import type { IntegrityRead, IntegrityReview } from '../lib/r1-integrity';
import { attemptLabels, clockText, r1RecordingStateCopy } from '../lib/r1-recording';
import { attemptParam, cueSecFrom, readStructuredReview, replacedAssessmentOf, reviewAttemptFrom, reviewTabFrom } from '../lib/r1-review';
import { isStagedAttempt } from '../lib/r1-staged-review';
import { clearReturnTo } from '../lib/return-to';
import { useAuthMe, useIsSharedViewer } from '../lib/auth';
import { apiErrorCopy } from '../lib/api-error-copy';
import { NextNotReviewed } from '../components/review/NextNotReviewed';
import { R1_QUEUE_LIST_PAGE_SIZE, R1_QUEUE_MAX_PAGE_SIZE, defaultQueueSort, queuePageFrom, queueSortFrom, queueViewFrom } from '../lib/r1-queue';
import { isReviewId, nextNotReviewed, othersNotReviewed, reviewQueueFrom, withReviewMark, type ReviewQueue } from '../lib/review-queue';
import { r1ListQueryFrom, sanitizeR1ListQuery, useServerCandidateListMode } from '../lib/candidate-list-server';
import { R1ServerNextNotReviewed } from '../components/review/ServerNextNotReviewed';
import type { R1ReviewResponse } from '../lib/r1-types';
import { FRESH } from '../lib/query/keys';
import { useAppQueryClient, useQueryPrefix } from '../lib/query/scope';
import {
  forgetAnswer,
  heldAnswer,
  r1IntegrityDecisionSaved,
  r1Keys,
  r1ReviewMarked,
  r1RoundChanged,
  readOnVisit,
  readThroughCache,
  storeR1Integrity,
} from '../lib/query/r1';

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

/**
 * The integrity read of one round (M044). `stale`: the last re-read failed, so the read on screen may be
 * out of date. `hadContent`: an earlier read of this round had something to show.
 */
interface IntegrityState {
  roundId: string;
  load: IntegrityLoad;
  stale: boolean;
  hadContent: boolean;
}

/** A decision saved on this page, and when on the page's integrity clock. */
interface IntegritySave {
  review: IntegrityReview;
  at: number;
}

interface IntegritySaves {
  roundId: string;
  byFlag: Map<string, IntegritySave>;
}

const integrityStart = (roundId: string): IntegrityState => ({ roundId, load: { status: 'loading' }, stale: false, hadContent: false });

/** A revisit's integrity state: the read held from the last visit, as if it had just landed. */
function integrityHeld(roundId: string, held: IntegrityRead | undefined): IntegrityState {
  return held === undefined ? integrityStart(roundId) : integrityLanded(integrityStart(roundId), held);
}

/** The state of this round: another round's never shows (S5, a new `roundId` starts loading). */
function integrityFor(state: IntegrityState, roundId: string): IntegrityState {
  return state.roundId === roundId ? state : integrityStart(roundId);
}

/** A read with something on it: kept on screen through a failed or unreadable re-read. */
function integrityIsGood(load: IntegrityLoad): boolean {
  return load.status === 'ready' && integrityHasContent(load.read);
}

function withReview(read: Extract<IntegrityRead, { state: 'ready' }>, flagId: string, review: IntegrityReview): IntegrityRead {
  return {
    ...read,
    attempts: read.attempts.map((entry) => ({
      ...entry,
      flags: entry.flags.map((flag) => (flag.flag_id === flagId ? { ...flag, review } : flag)),
    })),
  };
}

/** A read with every decision saved on this page after it started put back over it. */
function withLaterSaves(read: IntegrityRead, saves: ReadonlyMap<string, IntegritySave>, startedAt: number): IntegrityRead {
  if (read.state !== 'ready') return read;
  let out: IntegrityRead = read;
  for (const [flagId, save] of saves) {
    if (save.at > startedAt && out.state === 'ready') out = withReview(out, flagId, save.review);
  }
  return out;
}

function integrityLanded(own: IntegrityState, read: IntegrityRead): IntegrityState {
  // An unreadable re-read does not replace a good read: it is kept, and said to be possibly out of date.
  if (read.state === 'malformed' && integrityIsGood(own.load)) return { ...own, stale: true };
  const load: IntegrityLoad = { status: 'ready', read };
  return { ...own, load, stale: false, hadContent: own.hadContent || integrityIsGood(load) };
}

function integrityFailed(own: IntegrityState, absent: boolean): IntegrityState {
  if (absent) return { ...own, load: { status: 'ready', read: { state: 'absent' } }, stale: false };
  if (integrityIsGood(own.load)) return { ...own, stale: true };
  return { ...own, load: { status: 'error' }, stale: false };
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
  // M045 S14: the browser data cache. A revisit paints the review held from the last visit at once.
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();
  const reviewKey = useMemo(() => r1Keys.review(prefix, roundId), [prefix, roundId]);
  const integrityCacheKey = useMemo(() => r1Keys.integrity(prefix, roundId), [prefix, roundId]);
  const [load, setLoad] = useState<Load>(() => {
    const held = heldAnswer<R1ReviewResponse>(cache, reviewKey);
    return held ? { status: 'ready', review: held, stale: false } : { status: 'loading' };
  });
  const [readKey, setReadKey] = useState(0);
  // Who is asking, from the sign-in check `ProtectedRoute` finished before this page rendered (M045 S8):
  // no /api/me read of its own, so a move to the next round costs none. Null only without the provider,
  // and then nobody is offered a write.
  const me = useAuthMe();
  // M039: a shared viewer reads this page with every tab, and changes nothing.
  const shared = useIsSharedViewer();

  // M039: an R1 review link is a sign-in return-to now; arriving here is its consume point.
  useEffect(clearReturnTo, []);

  useEffect(() => {
    let live = true;
    // Audited: one read a visit (FRESH.audited), and again only when the page asks (`readKey`).
    readThroughCache(cache, reviewKey, () => api.getR1Review(roundId), FRESH.audited, readKey > 0)
      .then((review) => {
        if (live) setLoad({ status: 'ready', review, stale: false });
      })
      .catch((error: unknown) => {
        if (!live) return;
        const status = statusOf(error);
        // 400 is an address that can never work, so a Try again would only fail the same way.
        if (status === 400 || status === 403 || status === 404) {
          // Never painted again on a later visit.
          forgetAnswer(cache, reviewKey);
          setLoad({ status: 'unavailable' });
        }
        // A re-read that fails leaves the page as it was, and says so.
        // A shared viewer gets words, never a machine code.
        else setLoad((current) => (current.status === 'ready' ? { ...current, stale: true } : { status: 'error', message: shared ? apiErrorCopy(error) : messageOf(error) }));
      });
    return () => {
      live = false;
    };
  }, [roundId, readKey, shared, cache, reviewKey]);

  // M044: the integrity read, for staff only. A shared viewer's page never asks (the route is not on
  // their allow-list), so nothing about it can reach them. The state belongs to one round: another round
  // starts from nothing (`integrityFor`).
  const [integrityState, setIntegrityState] = useState<IntegrityState>(() =>
    shared ? integrityStart(roundId) : integrityHeld(roundId, heldAnswer<IntegrityRead>(cache, integrityCacheKey)),
  );
  const [integrityKey, setIntegrityKey] = useState(0);
  // A logical clock shared by reads and decision saves: a read that started before a save must not put
  // the decision back as it was before it (S5). Saves are kept per round.
  const integrityClockRef = useRef(0);
  const integritySavesRef = useRef<IntegritySaves>({ roundId, byFlag: new Map() });
  useEffect(() => {
    if (shared) return undefined;
    let live = true;
    const startedAt = (integrityClockRef.current += 1);
    // Audited too: one read a visit, and again only when the page asks (a re-read or Try again).
    readThroughCache(cache, integrityCacheKey, () => api.getR1Integrity(roundId), FRESH.audited, readKey > 0 || integrityKey > 0)
      .then((read) => {
        if (!live) return;
        const saves = integritySavesRef.current.roundId === roundId ? integritySavesRef.current.byFlag : new Map<string, IntegritySave>();
        const shown = withLaterSaves(read, saves, startedAt);
        // Held as the page shows it: a decision saved while this read was out stays on the next visit.
        if (shown !== read) storeR1Integrity(cache, integrityCacheKey, shown);
        setIntegrityState((current) => integrityLanded(integrityFor(current, roundId), shown));
      })
      .catch((error: unknown) => {
        if (!live) return;
        // A route the API does not have yet, or a round this person cannot read: no tab. Anything else
        // keeps a good read on screen, marked stale, and otherwise says it failed: never in the console.
        setIntegrityState((current) => integrityFailed(integrityFor(current, roundId), integrityReadIsAbsent(error)));
      });
    return () => {
      live = false;
    };
  }, [roundId, shared, readKey, integrityKey, cache, integrityCacheKey]);

  const integrity = integrityFor(integrityState, roundId);

  /** Reads again. A good read stays on screen (and every half-typed note in it) until the answer is in. */
  const rereadIntegrity = useCallback(() => {
    setIntegrityState((current) => {
      const own = integrityFor(current, roundId);
      return integrityIsGood(own.load) ? { ...own, stale: false } : { ...own, stale: false, load: { status: 'loading' } };
    });
    setIntegrityKey((key) => key + 1);
  }, [roundId]);

  const onIntegrityReview = useCallback(
    (flagId: string, saved: IntegrityReview) => {
      if (integritySavesRef.current.roundId !== roundId) integritySavesRef.current = { roundId, byFlag: new Map() };
      integritySavesRef.current.byFlag.set(flagId, { review: saved, at: (integrityClockRef.current += 1) });
      r1IntegrityDecisionSaved(cache, integrityCacheKey, flagId, saved);
      setIntegrityState((current) => {
        const own = integrityFor(current, roundId);
        if (own.load.status !== 'ready' || own.load.read.state !== 'ready') return own;
        return { ...own, load: { status: 'ready', read: withReview(own.load.read, flagId, saved) } };
      });
    },
    [roundId, cache, integrityCacheKey],
  );

  // One polite region for the page: what "Play from" did, and a saved decision. It sits outside the tabs,
  // so it still speaks once the Recording tab has replaced Integrity on screen.
  const [announcement, setAnnouncement] = useState({ text: '', n: 0 });
  const announce = useCallback((text: string) => setAnnouncement((current) => ({ text, n: current.n + 1 })), []);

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
  // Structured Lexy bots: null for every role-play round, whose page is unchanged.
  // A shared viewer never gets staff texts or integrity warnings, whatever the API sent (m11, both layers).
  const structured = useMemo(() => readStructuredReview(review?.structured, { shared }), [review, shared]);
  const structuredResult = structured !== null && (structured.state === 'verdict' || structured.state === 'cut_short' || structured.state === 'not_scored');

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
  /**
   * M045 S11, server mode (design 3d): with no id lists handed over (the list handed its query, or the
   * page was opened from a bare link), the server walks the R1 list's query (`/api/interview-rounds/
   * review-next`) and is asked again after a mark. A history entry holding pull request 551's id lists keeps the
   * walk above, and legacy mode is unchanged.
   */
  const serverListMode = useServerCandidateListMode();
  const serverWalk = serverListMode && !shared && handedQueue === null && marksAvailable;
  const serverListQuery = serverWalk
    ? r1ListQueryFrom(routerState) ?? sanitizeR1ListQuery(typeof handedListSearch === 'string' ? handedListSearch : '') ?? ''
    : '';
  const needsRead = marksAvailable && !shared && !handedHasNext && !serverWalk;
  const [readQueue, setReadQueue] = useState<{ roundId: string; queue: ReviewQueue | null } | null>(null);
  useEffect(() => {
    if (!needsRead) return undefined;
    let live = true;
    // The list's own key and freshness (writes nothing when read): a view read in the last 30 s is not asked again.
    const query = { view: 'to-review' as const, ...queueRead, pageSize: R1_QUEUE_MAX_PAGE_SIZE };
    readOnVisit(cache, r1Keys.list(prefix, query), () => api.listR1Queue(query), FRESH.r1List)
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
  }, [needsRead, roundId, queueRead, cache, prefix]);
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
  const asked = reviewTabFrom(searchParams.get('tab'), !shared);
  // The Briefing tab describes the role-play, so a structured round has none and opens Overview instead.
  const requested = structured !== null && asked === 'briefing' ? 'overview' : asked;
  // Shown when there is something to show. A read that is out, failed or could not be read draws the tab
  // only for an address that asked for it, or a round whose earlier read had content (B1): with integrity
  // off, nothing new appears on the page.
  const integrityAsked = requested === 'integrity' || integrity.hadContent;
  const integrityTab =
    !shared &&
    (integrityIsGood(integrity.load) ||
      (integrityAsked &&
        (integrity.load.status === 'loading' ||
          integrity.load.status === 'error' ||
          (integrity.load.status === 'ready' && integrity.load.read.state === 'malformed'))));
  const tab =
    (requested === 'recording' && recordingDisabled) || (requested === 'integrity' && !integrityTab) ? 'overview' : requested;

  const integrityLoad = integrity.load;
  const integrityTurns = useMemo(() => {
    if (shared || integrityLoad.status !== 'ready' || integrityLoad.read.state !== 'ready' || !attempt) return undefined;
    const entry = integrityLoad.read.attempts.find((item) => item.session_id === attempt.session_id);
    return entry && entry.integrity_turn_indexes.length > 0 ? new Set(entry.integrity_turn_indexes) : undefined;
  }, [attempt, integrityLoad, shared]);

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
  // The API's own rule for a note: an admin or an interviewer, on any candidate.
  const mayAddNotes = !shared && me !== null && hasFullAccess(me.role);

  return (
    <CandidateShell variant="inset" className="type-dense">
      <ReviewHeader
        review={body}
        candidateName={candidateName}
        attempt={attempt}
        mayCancelRejection={mayCancelRejection}
        onSelectAttempt={selectAttempt}
        onChanged={() => {
          // A cancelled rejection (or a failed one: the round may have moved): what other pages show is stale.
          r1RoundChanged(cache, prefix, body.round.candidate_id);
          reread();
        }}
        mayMarkReviewed={mayAddNotes}
        reviewerId={me?.userId ?? null}
        nextNotReviewed={
          serverWalk ? (
            <R1ServerNextNotReviewed
              listQuery={serverListQuery}
              listSearch={handedListSearch}
              roundId={roundId}
              refreshKey={String(roundReviewed)}
              list={{ to: typeof handedListSearch === 'string' && handedListSearch.startsWith('?') ? `/interviews${handedListSearch}` : '/interviews' }}
            />
          ) : r1Queue && marksAvailable && !shared ? (
            <NextNotReviewed
              next={nextRoundId ? { to: `/interviews/${encodeURIComponent(nextRoundId)}`, state: { listSearch: handedListSearch, reviewQueue: r1Queue } } : null}
              others={others.count}
              othersAtLeast={others.atLeast}
              currentOpen={r1Queue.open.includes(roundId)}
              list={{ to: typeof handedListSearch === 'string' && handedListSearch.startsWith('?') ? `/interviews${handedListSearch}` : '/interviews' }}
            />
          ) : null
        }
        onReviewMark={(mark) => {
          r1ReviewMarked(cache, prefix, roundId, body.round.candidate_id, mark);
          setLoad((current) =>
            current.status === 'ready' ? { ...current, review: { ...current.review, round: { ...current.review.round, review_mark: mark } } } : current,
          );
        }}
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
            panel:
              structured && structuredResult ? (
                <StructuredResult review={body} structured={structured} candidateName={candidateName} onOpenTurn={openTurn} />
              ) : (
                <OverviewPanel review={body} attempt={attempt} candidateName={candidateName} onOpenTurn={openTurn} onCheckAgain={reread} />
              ),
          },
          ...(structured
            ? []
            : [
                {
                  id: 'briefing',
                  label: 'Briefing',
                  panel: <BriefingPanel rubric={body.rubric} attempt={attempt} staged={isStagedAttempt(body.call_maps, attempt?.session_id)} />,
                },
              ]),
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
                      load={integrity.load}
                      stale={integrity.stale}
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
