/**
 * lib/r1/review-next.ts — "Next not reviewed" on the R1 review page, answered by the server
 * (M045 S10, design 3m "Next not reviewed"; GET /api/interview-rounds/review-next).
 *
 * It reproduces what pull request #551 shipped in the browser (web/src/pages/R1ReviewPage.tsx and
 * web/src/lib/review-queue.ts), from the R1 list's query the review page was handed:
 *   - the walk covers the queue's "Not reviewed" view (to-review), ONE page of 50 rounds (the API's
 *     largest page): when the reviewer came from that view, the 50-round page holding the 25-round list
 *     page they came from, with its sort and its dry-run setting; otherwise the first page, oldest first;
 *   - the order is that page's order, every round on it is open (the view holds unmarked rounds only),
 *     and the view's count says how many are on its other pages (`beyond`);
 *   - next: the first open round after the current one, never the current one; the current one not on
 *     the page starts the walk at the top of the page. One change from #551, which wrapped at the end of
 *     its block: when the current round is the last open one of its 50-round block and the view goes on,
 *     the walk continues on the view's next block (row 50 to row 51), and wraps to the view's first round
 *     only at the true end of the view. Those are the only extra reads;
 *   - others: the open rounds on the page other than the current one plus those beyond; when rounds lie
 *     beyond and the current one is not on the page, one fewer and `at_least` (it may be among them).
 * Each id is a UUID (the queue's own ids, checked). No count is read when the API answers no counts
 * (marks unavailable): `available: false`, and the page shows no link, as #551 did.
 *
 * The read is the queue read itself (lib/r1/queue.ts readR1Queue), unchanged: the same rounds, scope,
 * and filters the list shows, and the same cost the review page paid for it before. This file only
 * adds the walk.
 */
import { readR1Queue, R1_QUEUE_MAX_PAGE_SIZE, R1_QUEUE_PAGE_SIZE, type R1QueueRound, type R1QueueSort } from './queue.js';
import type { R1DbClient } from '../../services/r1-assessment.js';
import type { R1StaffActor } from './recording/access.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface R1ReviewWalkQueue {
  order: readonly string[];
  open: readonly string[];
  beyond?: number;
}

/** The page of the to-review view the walk reads, from the list's query (R1ReviewPage `queueRead`). */
export function r1ReviewNextRead(listQuery: { view?: unknown; sort?: unknown; page?: unknown; dry_runs?: unknown }): {
  sort: R1QueueSort; page: number; includeDryRuns: boolean;
} {
  // The list reads an absent or unknown view as "to-review" (r1-queue.ts queueViewFrom).
  if (listQuery.view === 'in-progress' || listQuery.view === 'reviewed' || listQuery.view === 'all') {
    return { sort: 'oldest', page: 1, includeDryRuns: false };
  }
  const sort: R1QueueSort = listQuery.sort === 'newest' ? 'newest' : 'oldest';
  const rawPage = typeof listQuery.page === 'string' && /^[1-9]\d{0,5}$/.test(listQuery.page) ? Number(listQuery.page) : 1;
  return {
    sort,
    page: Math.floor(((rawPage - 1) * R1_QUEUE_PAGE_SIZE) / R1_QUEUE_MAX_PAGE_SIZE) + 1,
    includeDryRuns: listQuery.dry_runs === 'include',
  };
}

/** review-queue.ts `nextNotReviewed`. */
export function nextNotReviewedOf(queue: R1ReviewWalkQueue, currentId: string): string | null {
  const open = new Set(queue.open);
  open.delete(currentId);
  if (open.size === 0) return null;
  const at = queue.order.indexOf(currentId);
  const n = queue.order.length;
  for (let step = 1; step <= n; step += 1) {
    const id = queue.order[(Math.max(at, -1) + step + n) % n]!;
    if (open.has(id)) return id;
  }
  return null;
}

/** review-queue.ts `othersNotReviewed`. */
export function othersNotReviewedOf(queue: R1ReviewWalkQueue, currentId: string): { count: number; atLeast: boolean } {
  const inside = queue.open.filter((id) => id !== currentId).length;
  const beyond = queue.beyond ?? 0;
  if (beyond > 0 && !queue.order.includes(currentId)) return { count: inside + beyond - 1, atLeast: true };
  return { count: inside + beyond, atLeast: false };
}

export interface R1ReviewNextAnswer {
  /** False when the queue answered no counts (marks unavailable): no walk, no link. */
  available: boolean;
  next_id: string | null;
  others_not_reviewed: number;
  /** `others_not_reviewed` is a floor ("At least N others"). */
  at_least: boolean;
  /** More not-reviewed rounds lie on the view's other pages ("More on other pages"). */
  beyond: boolean;
  /**
   * The current round is itself in the "Not reviewed" view: it is on the block read (every round there
   * is open). Exact whenever it decides the page's words (no other round left: the view then holds at
   * most this one, and the block read is its only page); false for a round the caller cannot see.
   */
  current_open: boolean;
}

export type R1ReviewNextResult =
  | { kind: 'ok'; body: R1ReviewNextAnswer }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' };

const NONE: R1ReviewNextAnswer = { available: false, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: false };

export async function readR1ReviewNext(
  db: R1DbClient,
  actor: R1StaffActor,
  listQuery: { view?: unknown; sort?: unknown; page?: unknown; dry_runs?: unknown },
  currentId: string,
  nowMs: number = Date.now(),
): Promise<R1ReviewNextResult> {
  const read = r1ReviewNextRead(listQuery);
  const block = (page: number) => readR1Queue(db, actor, {
    view: 'to-review', sort: read.sort, page, pageSize: R1_QUEUE_MAX_PAGE_SIZE, search: '',
    includeDryRuns: read.includeDryRuns,
  }, nowMs);
  const result = await block(read.page);
  if (result.kind !== 'ok') return result;
  const viewSize = result.body.counts?.['to-review'];
  const order = result.body.rounds.map((round) => round.id);
  if (typeof viewSize !== 'number' || !order.every((id) => UUID.test(id))) return { kind: 'ok', body: NONE };
  const openOf = (rounds: readonly R1QueueRound[]) =>
    rounds.filter((round) => round.review_mark === null || round.review_mark === undefined).map((round) => round.id);
  const open = openOf(result.body.rounds);
  const beyond = Math.max(0, viewSize - order.length);
  const queue: R1ReviewWalkQueue = { order, open, ...(beyond > 0 ? { beyond } : {}) };
  const others = othersNotReviewedOf(queue, currentId);

  // The next open round after the current one INSIDE this block, without wrapping.
  const at = order.indexOf(currentId);
  const openSet = new Set(open);
  let next: string | null = null;
  for (let i = Math.max(at, -1) + 1; i < order.length; i += 1) {
    if (order[i] !== currentId && openSet.has(order[i]!)) { next = order[i]!; break; }
  }
  if (next === null && at >= 0) {
    // Past the block's last open round: the view's next block, or its first block at the true end.
    const blockPage = result.body.page;
    const lastPage = Math.max(1, Math.ceil(viewSize / R1_QUEUE_MAX_PAGE_SIZE));
    const followPage = blockPage < lastPage ? blockPage + 1 : 1;
    if (followPage !== blockPage) {
      const follow = await block(followPage);
      if (follow.kind === 'ok' && follow.body.rounds.every((round) => UUID.test(round.id))) {
        next = openOf(follow.body.rounds).find((id) => id !== currentId) ?? null;
      }
    }
  }
  // A single block, an unreadable next block, or nothing open there: wrap within this block (#551).
  if (next === null) next = nextNotReviewedOf(queue, currentId);
  return {
    kind: 'ok',
    body: {
      available: true,
      next_id: next,
      others_not_reviewed: others.count,
      at_least: others.atLeast,
      beyond: beyond > 0,
      current_open: open.includes(currentId),
    },
  };
}
