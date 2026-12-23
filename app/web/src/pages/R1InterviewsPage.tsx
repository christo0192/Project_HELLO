/**
 * R1 interviews: the queue of R1 rounds across candidates, one server page at a time.
 *
 *   /interviews?view=to-review|in-progress|reviewed|all&sort=oldest|newest&page=n&dry_runs=include
 *
 * It opens on To review, oldest first. The API decides what each view holds and who sees which round
 * (`GET /api/interview-rounds`), so the rows and the total are only ever what this person may read.
 *
 * The search goes in no URL: it is a candidate's name, so it stays out of the address, a browser's history
 * and a link passed along, and it reaches the API in the body of a POST. Leaving the page drops it.
 *
 * A read that changes what is shown clears the rows first: a list under the wrong tab reads as true.
 * Each block keeps its size while it loads, and nothing rises in.
 *
 * M045 S14: the list is read through the browser data cache (lib/query/r1.ts `useR1Rounds`). A view, sort,
 * page or search seen in the last 30 seconds shows at once with no request; an older one shows at once and
 * is read again behind it. Moving to a view or page not held still clears the rows (no previous rows are
 * kept on screen: the skeleton between pages is today's, on purpose). A searched answer is not kept.
 *
 * A fact reads here as it does on the candidate's R1 tab and the review: a status, a recording and a
 * verdict each take their family (design/tones), from the same maps. "Not scored" and a withheld result
 * claim nothing, so they have no hue. A row's result is the AI's, and the column says so.
 *
 * A round held over Google Meet carries a "Via Meet" chip and its status never talks of a link
 * (`roundStatusWord`); a row without `channel: 'meet'` is exactly as before.
 *
 * Structured Lexy bots (design v3, 1.3): a row of a round tied to or run on an interview bot carries a chip
 * with the bot's name, its verdict shows the word and never a number (`r1RoundResultView`), and an interview
 * cut short says so. A role-play row has no `bot_name` and reads exactly as before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  EmptyPanel,
  ErrorPanel,
  Pagination,
  SegmentedControl,
  Skeleton,
  Switch,
  TBody,
  THead,
  Table,
  Td,
  Th,
  Tr,
  countTone,
  cx,
  figureToneClass,
} from '../components/design';
import { CandidateInput, Tag } from '../components/design/candidate';
import { FAMILY_CLASSES, stateTextClass, verdictFamily } from '../components/design/tones';
import { VerdictMark } from '../components/r1-review/VerdictBlock';
import { ViaMeetTag } from '../components/r1/ViaMeetTag';
import { ReviewedTick } from '../components/review/ReviewedTick';
import { useAuthUserId } from '../lib/auth';
import { CandidateShell } from '../components/talent/CandidateShell';
import { candidateDisplayName } from '../components/talent/ResumeReviewBadge';
import { formatDate, formatRelative } from '../lib/datetime';
import { attemptsLabel, r1StatusTone } from '../lib/r1';
import {
  R1_QUEUE_SORT_OPTIONS,
  queueViewOptions,
  defaultQueueSort,
  queueFigureTone,
  queuePageFrom,
  queueRecording,
  queueSortFrom,
  queueSummary,
  queueViewFrom,
  r1ResultWords,
} from '../lib/r1-queue';
import { STRUCTURED_CUT_SHORT_SENTENCE, roundStatusWord, shownRoundStatus } from '../lib/r1-review';
import { r1OwnStatus, r1OwnStatusLine } from '../lib/r1-own-status';
import type { ReviewQueue } from '../lib/review-queue';
import { useServerCandidateListMode } from '../lib/candidate-list-server';
import { useR1Rounds } from '../lib/query/r1';
import type { R1QueueResponse, R1QueueRound, R1QueueSort, R1QueueView } from '../lib/r1-types';

/** How long the typing must stop before a search goes to the API. */
const SEARCH_WAIT_MS = 250;

const SKELETON_ROWS = 6;

/** The empty views once they follow review marks (0171). */
const MARK_EMPTY_WORDS: Readonly<Record<R1QueueView, { title: string; hint?: string }>> = {
  'to-review': { title: 'Every finished interview has been reviewed.', hint: 'A finished interview appears here until somebody marks it reviewed.' },
  'in-progress': { title: 'No R1 interview is in progress.' },
  reviewed: { title: 'No R1 interview has been marked reviewed yet.', hint: 'Open an interview and press Mark reviewed.' },
  all: { title: 'No R1 interview has been sent yet.' },
};

const EMPTY_WORDS: Readonly<Record<R1QueueView, { title: string; hint?: string }>> = {
  'to-review': { title: 'Nothing is waiting for review.', hint: 'A finished interview appears here until its outcome is settled.' },
  'in-progress': { title: 'No R1 interview is in progress.' },
  reviewed: { title: 'No R1 interview has a settled outcome yet.', hint: 'An outcome is settled when the candidate’s status is written, or a rejection is cancelled.' },
  all: { title: 'No R1 interview has been sent yet.' },
};

/** ErrorPanel puts it in plain words, so it needs only what was thrown. */
function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : '';
}

const RESULT_CELL = 'inline-flex items-center gap-2 whitespace-nowrap';

/** The verdict a mark stands for: the row's family follows what it shows, a stored older result included. */
const VERDICT_OF_MARK = { full: 'advance', half: 'hold', empty: 'reject' } as const;

function ResultCell({ round, nowMs }: { round: R1QueueRound; nowMs: number }) {
  // A structured interview with too little answered to rate: no verdict, and no score is coming. The
  // same words as the review and the candidate's R1 tab.
  if (!round.scores_withheld && round.result?.state === 'cut_short') {
    return <span className="text-label text-ink-secondary">{STRUCTURED_CUT_SHORT_SENTENCE}</span>;
  }
  const result = r1ResultWords(round, nowMs);
  if (result.kind === 'text') return <span className="text-label text-ink-secondary">{result.text}</span>;
  const { word, mark, overall, warnings } = result.verdict;
  const family = verdictFamily(VERDICT_OF_MARK[mark]);
  return (
    <span className={cx(RESULT_CELL, family && FAMILY_CLASSES[family].text)}>
      <VerdictMark mark={mark} />
      <span className="font-medium">{word}</span>
      {overall !== null && <span className="tabular-nums">{Math.round(overall)}</span>}
      {warnings && <span className="text-label text-ink-secondary">With warnings</span>}
    </span>
  );
}

/** The last attempt to end, for "Ended 2 days ago". */
function lastEnded(round: R1QueueRound): string | null {
  return round.attempts.reduce<string | null>((latest, attempt) => {
    if (!attempt.ended_at) return latest;
    return latest === null || Date.parse(attempt.ended_at) > Date.parse(latest) ? attempt.ended_at : latest;
  }, null);
}

/**
 * "Next not reviewed" on the review, handed over with a row of the "Not reviewed" view so opening one costs
 * no read of the view: these rows in order, the ones with no mark (all of them, as the view stands), and
 * how many more the view's count puts on its other pages. Null for every other view (its rows do not say
 * which are finished and free of an appeal), a search (no count), or an API without marks; the review then
 * reads the view itself.
 */
function reviewQueueOfView(answer: R1QueueResponse | null): ReviewQueue | null {
  if (!answer || answer.view !== 'to-review') return null;
  const viewSize = answer.counts?.['to-review'];
  if (typeof viewSize !== 'number' || answer.rounds.some((round) => round.review_mark === undefined)) return null;
  const order = answer.rounds.map((round) => round.id);
  const open = answer.rounds.filter((round) => round.review_mark === null).map((round) => round.id);
  const beyond = Math.max(0, viewSize - order.length);
  return { order, open, ...(beyond > 0 ? { beyond } : {}) };
}

function QueueRow({ round, listSearch, reviewQueue, reviewerId }: { round: R1QueueRound; listSearch: string; reviewQueue: ReviewQueue | null; reviewerId: string | null }) {
  const name = candidateDisplayName(round.candidate_name);
  const nowMs = Date.now();
  const status = roundStatusWord(round, round.attempts, nowMs);
  // The tone follows the word: "Link open" takes In progress's, and a lapsed link reads Expired and takes its.
  const statusShade = stateTextClass(r1StatusTone(shownRoundStatus(round, round.attempts, nowMs)));
  const recording = queueRecording(round);
  const ended = lastEnded(round);
  // The R1 interview's own status (0156): said as R1's, never as the candidate's screening status.
  const ownStatus = r1OwnStatusLine(r1OwnStatus(round));
  return (
    <Tr>
      <Td className="py-2.5">
        <Link
          to={`/interviews/${round.id}`}
          state={reviewQueue ? { listSearch, reviewQueue } : { listSearch }}
          className="font-medium text-ink underline underline-offset-2 hover:text-ink-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
        >
          {name}
        </Link>
        <ReviewedTick mark={round.review_mark} reviewerId={reviewerId} className="ml-2" />
        {round.is_staff_dry_run && <span className="ml-2"><Tag>Staff dry run</Tag></span>}
        <ViaMeetTag channel={round.channel} className="ml-2" />
        {round.bot_name && (
          <Tag srPrefix="Interview:" className="ml-2 max-w-full whitespace-normal break-words">
            {round.bot_name}
          </Tag>
        )}
        {/* The columns this width has no room for, in one line. */}
        <p className="mt-0.5 text-meta text-ink-tertiary md:hidden">
          <span className={statusShade}>{status}</span>
          {` · ${attemptsLabel(round)}`}
          {recording && (
            <>
              {' · Recording: '}
              <span className={stateTextClass(recording.tone)}>{recording.tag}</span>
            </>
          )}
        </p>
        {ownStatus && <p className="text-meta text-ink-tertiary md:hidden">{ownStatus}</p>}
      </Td>
      <Td className="py-2.5"><ResultCell round={round} nowMs={nowMs} /></Td>
      <Td className="hidden py-2.5 md:table-cell">
        <span className={cx('text-label', statusShade)}>{status}</span>
        {ownStatus && <p className="text-meta text-ink-tertiary">{ownStatus}</p>}
      </Td>
      <Td className="hidden whitespace-nowrap py-2.5 text-label text-ink-secondary md:table-cell">{attemptsLabel(round)}</Td>
      <Td className="hidden py-2.5 md:table-cell">
        {recording ? (
          <Tag tone={recording.tone} srPrefix="Recording:">{recording.tag}</Tag>
        ) : (
          <>
            <span aria-hidden="true">–</span>
            <span className="sr-only">No attempt yet</span>
          </>
        )}
      </Td>
      <Td className="hidden whitespace-nowrap py-2.5 md:table-cell">
        <span className="text-label">{formatDate(round.created_at)}</span>
        {ended && <p className="text-meta text-ink-tertiary">Ended {formatRelative(ended)}</p>}
      </Td>
    </Tr>
  );
}

const HEADERS: ReadonlyArray<{ label: string; wide?: boolean }> = [
  { label: 'Candidate' },
  { label: 'AI recommendation' },
  { label: 'Status', wide: true },
  { label: 'Attempts', wide: true },
  { label: 'Recording', wide: true },
  { label: 'Sent', wide: true },
];

function QueueTable({ rounds, listSearch, reviewQueue, reviewerId }: { rounds: readonly R1QueueRound[]; listSearch: string; reviewQueue: ReviewQueue | null; reviewerId: string | null }) {
  return (
    <Table bare caption="R1 interviews">
      <THead>
        <tr>
          {HEADERS.map(({ label, wide }) => (
            <Th key={label} className={wide ? 'hidden md:table-cell' : undefined}>{label}</Th>
          ))}
        </tr>
      </THead>
      <TBody>
        {rounds.map((round) => <QueueRow key={round.id} round={round} listSearch={listSearch} reviewQueue={reviewQueue} reviewerId={reviewerId} />)}
      </TBody>
    </Table>
  );
}

/** The rows at their final height, so the page does not move when the answer lands. */
function QueueSkeleton() {
  return (
    <div role="status" aria-label="Loading R1 interviews" className="divide-y divide-line">
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <div key={index} className="flex h-14 items-center gap-6">
          <Skeleton width="30%" height={16} radius={3} />
          <Skeleton width="20%" height={16} radius={3} />
        </div>
      ))}
    </div>
  );
}

export function R1InterviewsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // A row hands this to the review, so its breadcrumb comes back to the same view and page.
  const { search: listSearch } = useLocation();
  const view = queueViewFrom(searchParams.get('view'));
  const sort = queueSortFrom(searchParams.get('sort'), view);
  const page = queuePageFrom(searchParams.get('page'));
  const includeDryRuns = searchParams.get('dry_runs') === 'include';

  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');

  const changeAddress = useCallback(
    (change: (params: URLSearchParams) => void) => {
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          change(params);
          return params;
        },
        // Filtering a list is not a navigation: Back leaves the queue.
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // The search commits when the typing stops, and starts again from the first page.
  const committed = useRef('');
  useEffect(() => {
    const next = draft.trim();
    if (next === committed.current) return undefined;
    const timer = setTimeout(() => {
      committed.current = next;
      setSearch(next);
      changeAddress((params) => params.delete('page'));
    }, SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [draft, changeAddress]);

  // One read per view, sort, page and search, through the data cache (no previous rows are kept on screen).
  const { rounds, retry } = useR1Rounds({ view, sort, page, search, includeDryRuns });
  const read = rounds.data;
  // The API answered its last page: the address follows it, and the read that causes fills the page.
  const answeredPage = read && read.page !== page ? read.page : null;
  useEffect(() => {
    if (answeredPage === null) return;
    changeAddress((params) => {
      if (answeredPage === 1) params.delete('page');
      else params.set('page', String(answeredPage));
    });
  }, [answeredPage, changeAddress]);

  const selectView = useCallback(
    (next: R1QueueView) => {
      changeAddress((params) => {
        if (next === 'to-review') params.delete('view');
        else params.set('view', next);
        params.delete('sort');
        params.delete('page');
      });
    },
    [changeAddress],
  );

  const selectSort = useCallback(
    (next: R1QueueSort) => {
      changeAddress((params) => {
        if (next === defaultQueueSort(view)) params.delete('sort');
        else params.set('sort', next);
        params.delete('page');
      });
    },
    [changeAddress, view],
  );

  const toggleDryRuns = useCallback(
    (next: boolean) => {
      changeAddress((params) => {
        if (next) params.set('dry_runs', 'include');
        else params.delete('dry_runs');
        params.delete('page');
      });
    },
    [changeAddress],
  );

  const answer = read && answeredPage === null ? read : null;
  // 0171: the views follow review marks when the API answers a `counts` field (null on a search). The last
  // answer's word, and the last counts, are kept while the next page loads and while searching, so the
  // labels never flip back and forth.
  const lastMarks = useRef(false);
  const lastCounts = useRef<R1QueueResponse['counts']>(null);
  if (answer) {
    lastMarks.current = answer.counts !== undefined;
    if (answer.counts) lastCounts.current = answer.counts;
    else if (answer.counts === undefined) lastCounts.current = null;
  }
  const marks = answer ? answer.counts !== undefined : lastMarks.current;
  const counts = answer?.counts ?? lastCounts.current;
  const reviewerId = useAuthUserId();
  // M045 S11, server mode: the review asks the server for "Next not reviewed" from this list's query
  // (its address, handed over as `listSearch`), so no id lists travel in router state.
  const serverListMode = useServerCandidateListMode();
  const reviewQueue = useMemo(() => (serverListMode ? null : reviewQueueOfView(answer)), [answer, serverListMode]);
  // A failed read says so at once with Retry, as today (the cache retries nothing by itself). Try again
  // forgets the failed read, so the page shows its loading look while it reads, as today.
  const failed = rounds.isError ? messageOf(rounds.error) : null;
  const total = answer?.total ?? 0;
  const pageSize = answer?.page_size ?? 25;
  const from = total === 0 ? 0 : ((answer?.page ?? 1) - 1) * pageSize + 1;

  return (
    <CandidateShell variant="inset">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 className="text-title text-ink">R1 interviews</h1>
        <Link
          to="/interviews/meet-bookings"
          className="textlink inline-flex min-h-6 items-center text-label font-medium text-ink focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
        >
          Meet bookings
        </Link>
      </div>

      <p data-testid="queue-summary" className="mt-3 flex min-h-9 items-baseline gap-2 text-sm text-ink">
        {answer ? (
          <>
            <span className={cx('text-stat tabular-nums', figureToneClass(countTone(answer.total, queueFigureTone(view))))}>
              {answer.total}
            </span>{' '}
            <span>{queueSummary(view, sort, answer.total, marks)}</span>
          </>
        ) : (
          !failed && <Skeleton width="16rem" height={24} radius={3} />
        )}
      </p>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl ariaLabel="Interviews to show" value={view} onChange={selectView} options={queueViewOptions(marks, counts)} />
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <SegmentedControl size="sm" ariaLabel="Order" value={sort} onChange={selectSort} options={R1_QUEUE_SORT_OPTIONS} />
          <label className="min-w-0">
            <span className="sr-only">Find a candidate by name</span>
            <CandidateInput
              type="search"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              maxLength={100}
              placeholder="Find by name"
              autoComplete="off"
              className="w-56 max-w-full sm:min-h-9 sm:py-1.5"
            />
          </label>
        </div>
      </div>

      <div className="mt-4">
        {failed !== null ? (
          <ErrorPanel message={failed} onRetry={retry} />
        ) : answer === null ? (
          <QueueSkeleton />
        ) : answer.rounds.length === 0 ? (
          <EmptyPanel
            title={search ? 'No interview in this view matches that name.' : (marks ? MARK_EMPTY_WORDS : EMPTY_WORDS)[view].title}
            hint={search ? undefined : (marks ? MARK_EMPTY_WORDS : EMPTY_WORDS)[view].hint}
          />
        ) : (
          <>
            <QueueTable rounds={answer.rounds} listSearch={listSearch} reviewQueue={reviewQueue} reviewerId={reviewerId} />
            <Pagination
              noun="interviews"
              hidePageSize
              state={{
                page: answer.page,
                pageSize: 25, // The type names the page sizes; this page never shows the select.
                pageCount: Math.max(1, Math.ceil(total / pageSize)),
                total,
                from,
                to: Math.min(total, from + pageSize - 1),
                setPage: (next) => changeAddress((params) => {
                  if (next <= 1) params.delete('page');
                  else params.set('page', String(next));
                }),
                setPageSize: () => undefined,
              }}
            />
          </>
        )}
      </div>

      <div className="mt-4 w-56 max-w-full">
        <Switch size="sm" checked={includeDryRuns} onCheckedChange={toggleDryRuns} label="Show staff dry runs" />
      </div>
    </CandidateShell>
  );
}
