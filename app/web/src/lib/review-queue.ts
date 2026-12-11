/**
 * "Next not reviewed" (owner-approved sample, 2026-12-10): from a candidate's page, or an R1 review, one
 * press opens the next one in the list the reviewer came from that nobody has marked reviewed yet.
 *
 * The queue travels in router state, as the list hands it over: the ids in the list's order and, among
 * them, the ones still not reviewed. Router state survives a reload (it lives in the browser's history
 * entry); a page opened from a bare link has none, and then shows no link. Marking the current one on the
 * page updates the queue in memory, and the next page is handed the updated queue, so the count and the
 * target stay right without reading the list again.
 */

export interface ReviewQueue {
  /** Every id in the list, in its order. */
  order: readonly string[];
  /** The ids among them still not reviewed. */
  open: readonly string[];
  /**
   * How many of the list's not-reviewed ones are outside `order`, when only a part of the list was read
   * (the R1 view's pages). Absent: `order` is the whole list.
   */
  beyond?: number;
}

/** Router state is untrusted input (any history entry): a queue longer than this is ignored. */
export const REVIEW_QUEUE_MAX = 5000;

/** Candidates and rounds are UUIDs; an id of any other shape never goes into an address. */
const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` has the shape of a candidate's or a round's id. */
export const isReviewId = (id: unknown): id is string => typeof id === 'string' && ID_SHAPE.test(id);

const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= REVIEW_QUEUE_MAX && value.every(isReviewId);

/** The queue a page was handed in its router state, or null. One id of the wrong shape rejects the whole queue. */
export function reviewQueueFrom(state: unknown): ReviewQueue | null {
  const queue = (state as { reviewQueue?: unknown } | null)?.reviewQueue as { order?: unknown; open?: unknown; beyond?: unknown } | undefined;
  if (!queue || !isIdList(queue.order) || !isIdList(queue.open)) return null;
  const inOrder = new Set(queue.order);
  const open = queue.open.filter((id) => inOrder.has(id));
  const { beyond } = queue;
  const counted = typeof beyond === 'number' && Number.isSafeInteger(beyond) && beyond > 0 ? { beyond } : {};
  return { order: queue.order, open, ...counted };
}

/**
 * A list's queue: its rows in order, and the ones whose review state says not reviewed. The queue covers
 * the first 5,000 rows of the list; a candidate beyond that starts the walk at the top.
 */
export function reviewQueueOf<T extends { id: string; review_state?: string | null }>(rows: readonly T[]): ReviewQueue {
  const capped = rows.slice(0, REVIEW_QUEUE_MAX);
  return { order: capped.map((row) => row.id), open: capped.filter((row) => row.review_state === 'not_reviewed').map((row) => row.id) };
}

/** The queue after `id` was marked reviewed (true) or unmarked (false). */
export function withReviewMark(queue: ReviewQueue, id: string, reviewed: boolean): ReviewQueue {
  if (queue.open.includes(id) === !reviewed || (!reviewed && !queue.order.includes(id))) return queue;
  const open = new Set(queue.open);
  if (reviewed) open.delete(id);
  else open.add(id);
  // In the list's order, as handed over.
  return { ...queue, order: queue.order, open: queue.order.filter((other) => open.has(other)) };
}

/**
 * The next id in the list's order, after `currentId`, that is still not reviewed, wrapping once to the
 * start. Never the current one. Null when no other one is left.
 */
export function nextNotReviewed(queue: ReviewQueue, currentId: string): string | null {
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

/**
 * How many others in the list are still not reviewed. `atLeast` when that is a floor: part of the list was
 * not read and the one on screen is not in the part that was, so it may be among the ones counted outside.
 */
export function othersNotReviewed(queue: ReviewQueue, currentId: string): { count: number; atLeast: boolean } {
  const inside = queue.open.filter((id) => id !== currentId).length;
  const beyond = queue.beyond ?? 0;
  if (beyond > 0 && !queue.order.includes(currentId)) return { count: inside + beyond - 1, atLeast: true };
  return { count: inside + beyond, atLeast: false };
}
