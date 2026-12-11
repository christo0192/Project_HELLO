/**
 * "Next not reviewed" in server mode (M045 S11, design 3d and 3m): the list hands its QUERY to the
 * record page in router state (`listQuery`, the list's own URL search string, at most 2 KB) instead
 * of every id in its order, and the record page asks the server for the next one and how many others
 * are left: `/api/candidates/review-next` from a candidate's page, `/api/interview-rounds/review-next`
 * from an R1 review. It asks again after a mark or unmark on the page (`refreshKey`), so the answer
 * reflects the change without any bookkeeping here; the last answer stays on screen while it does.
 *
 * Whether the one on screen is itself still to review ("All others reviewed" against "All reviewed in
 * this list") is the server's `current_open`.
 *
 * Until the first answer the link's room is kept (invisible, so nothing beside it moves when it
 * arrives). An answer the server cannot give (an error, a filter it cannot apply) shows no link, as a
 * page opened from a bare link shows none. A 404 switches the tab to the legacy list (the module's
 * fallback) and shows no link: the legacy page needs the id list this page was not handed.
 */
import { useEffect, useRef, useState } from 'react';
import {
  fetchCandidateReviewNext,
  fetchR1ReviewNext,
  type CandidateReviewNextAnswer,
  type R1ReviewNextAnswer,
} from '../../lib/candidate-list-server';
import { NextNotReviewed, type NextNotReviewedTarget } from './NextNotReviewed';
import { useAuthUserId } from '../../lib/auth';

/** A review-next answer still a few seconds behind the newest marks is asked once more after this. */
const PENDING_RETRY_MS = 2000;

type Walk<T> = { key: string; answer: T } | { key: string; failed: true } | null;

/**
 * The last answers, by key (list query, current id, mark state), kept in memory for this tab so the
 * Phone tab shown again (the component mounts again) does not ask again when nothing changed. Small
 * and bounded; a mark or unmark changes the key, so it always asks then.
 */
const WALK_CACHE_MAX = 20;
const walkCache = new Map<string, unknown>();
function remember(key: string, answer: unknown): void {
  walkCache.delete(key);
  walkCache.set(key, answer);
  while (walkCache.size > WALK_CACHE_MAX) walkCache.delete(walkCache.keys().next().value as string);
}

/** Tests only: a fresh tab. */
export function resetWalkCacheForTests(): void {
  walkCache.clear();
}

function useWalk<T extends { pending_refresh?: number }>(
  key: string,
  read: (signal: AbortSignal) => Promise<T>,
): Walk<T> {
  const [walk, setWalk] = useState<Walk<T>>(() => (walkCache.has(key) ? { key, answer: walkCache.get(key) as T } : null));
  const [again, setAgain] = useState(0);
  const retried = useRef<string | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (again === 0 && walkCache.has(key)) {
      setWalk({ key, answer: walkCache.get(key) as T });
      return undefined;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    readRef.current(controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        setWalk({ key, answer });
        if ((answer.pending_refresh ?? 0) > 0 && retried.current !== key) {
          // Behind by a moment: asked once more, and not remembered until then.
          timer = window.setTimeout(() => {
            retried.current = key;
            setAgain((n) => n + 1);
          }, PENDING_RETRY_MS);
        } else {
          remember(key, answer);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setWalk({ key, failed: true });
      });
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [key, again]);
  return walk;
}

/** The link's room while the first answer is out: the widest of its lines, invisible. */
function Placeholder({ list }: { list: NextNotReviewedTarget }) {
  return (
    <span aria-hidden="true" className="invisible" data-next-not-reviewed-pending="">
      <NextNotReviewed next={null} others={0} currentOpen={false} list={list} />
    </span>
  );
}

export interface CandidateServerNextNotReviewedProps {
  /** The list's query the page was handed (sanitized). */
  listQuery: string;
  /** The list's address, passed on so Back from the next page still returns to the list. */
  listSearch: string | undefined;
  currentId: string;
  /** Changes after a mark or unmark: the server is asked again. */
  refreshKey: string;
  list: NextNotReviewedTarget;
}

export function CandidateServerNextNotReviewed({ listQuery, listSearch, currentId, refreshKey, list }: CandidateServerNextNotReviewedProps) {
  // The signed-in user leads the key: a remembered answer is never another person's.
  const user = useAuthUserId() ?? '';
  const key = `${listQuery}#${currentId}#${refreshKey}#${user}`;
  const walk = useWalk<CandidateReviewNextAnswer>(key, (signal) => fetchCandidateReviewNext(listQuery, currentId, signal));
  // An answer for another candidate (the page moved on) is never shown for this one.
  if (walk === null || !walk.key.startsWith(`${listQuery}#${currentId}#`)) return <Placeholder list={list} />;
  if ('failed' in walk) return null;
  const { answer } = walk;
  return (
    <NextNotReviewed
      next={
        answer.next_id
          ? { to: `/candidates/${encodeURIComponent(answer.next_id)}?tab=phone`, state: { listSearch, listQuery } }
          : null
      }
      others={answer.others_not_reviewed}
      othersAtLeast={answer.search_capped}
      currentOpen={answer.current_open}
      list={list}
    />
  );
}

export interface R1ServerNextNotReviewedProps {
  /** The R1 list's query the review was handed (sanitized; '' for a review opened from a bare link). */
  listQuery: string;
  listSearch: unknown;
  roundId: string;
  refreshKey: string;
  list: NextNotReviewedTarget;
}

export function R1ServerNextNotReviewed({ listQuery, listSearch, roundId, refreshKey, list }: R1ServerNextNotReviewedProps) {
  const user = useAuthUserId() ?? '';
  const key = `${listQuery}#${roundId}#${refreshKey}#${user}`;
  const walk = useWalk<R1ReviewNextAnswer & { pending_refresh?: number }>(key, (signal) => fetchR1ReviewNext(listQuery, roundId, signal));
  if (walk === null || !walk.key.startsWith(`${listQuery}#${roundId}#`)) return <Placeholder list={list} />;
  if ('failed' in walk || !walk.answer.available) return null;
  const { answer } = walk;
  return (
    <NextNotReviewed
      next={
        answer.next_id
          ? {
              to: `/interviews/${encodeURIComponent(answer.next_id)}`,
              state: { ...(typeof listSearch === 'string' ? { listSearch } : {}), listQuery },
            }
          : null
      }
      others={answer.others_not_reviewed}
      othersAtLeast={answer.at_least}
      currentOpen={answer.current_open}
      list={list}
    />
  );
}
