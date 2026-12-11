import { describe, expect, it } from 'vitest';
import { REVIEW_QUEUE_MAX, isReviewId, nextNotReviewed, othersNotReviewed, reviewQueueFrom, reviewQueueOf, withReviewMark } from './review-queue';

/** Made-up UUIDs: a queue from router state takes ids of that shape only. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, D, X, ZZ] = [1, 2, 3, 4, 24, 26].map(uuid) as [string, string, string, string, string, string];

const q = (order: string[], open: string[]) => ({ order, open });

describe('the review queue', () => {
  it('is built from a list in its order, with the not-reviewed rows', () => {
    expect(
      reviewQueueOf([
        { id: A, review_state: 'reviewed' },
        { id: B, review_state: 'not_reviewed' },
        { id: C, review_state: null },
        { id: D, review_state: 'not_reviewed' },
      ]),
    ).toEqual(q([A, B, C, D], [B, D]));
  });

  it('covers the first 5,000 rows of a list', () => {
    const rows = Array.from({ length: REVIEW_QUEUE_MAX + 2 }, (_, i) => ({ id: uuid(i), review_state: 'not_reviewed' }));
    const queue = reviewQueueOf(rows);
    expect(queue.order).toHaveLength(REVIEW_QUEUE_MAX);
    expect(queue.open).toHaveLength(REVIEW_QUEUE_MAX);
    // A candidate beyond them starts the walk at the top.
    expect(nextNotReviewed(queue, uuid(REVIEW_QUEUE_MAX + 1))).toBe(uuid(0));
  });

  it('finds the next one after the current, wrapping once, never the current itself', () => {
    const queue = q([A, B, C, D], [A, C, D]);
    expect(nextNotReviewed(queue, A)).toBe(C);
    expect(nextNotReviewed(queue, C)).toBe(D);
    expect(nextNotReviewed(queue, D)).toBe(A);
    expect(nextNotReviewed(q([A, B], [B]), B)).toBeNull();
    // A current one the list does not hold (opened from elsewhere): the first not reviewed.
    expect(nextNotReviewed(queue, ZZ)).toBe(A);
    expect(nextNotReviewed(q([], []), A)).toBeNull();
  });

  it('takes a mark and an undo for an id the list holds, and nothing for one it does not', () => {
    const queue = q([A, B, C], [A, B]);
    expect(withReviewMark(queue, A, true)).toEqual(q([A, B, C], [B]));
    expect(withReviewMark(queue, C, false).open).toEqual([A, B, C]);
    // An undo puts it back at its place in the list, and an unchanged state hands back the same queue.
    expect(withReviewMark(q([A, B, C], [A, C]), B, false).open).toEqual([A, B, C]);
    expect(withReviewMark(queue, A, false)).toBe(queue);
    expect(withReviewMark(queue, C, true)).toBe(queue);
    expect(withReviewMark(queue, ZZ, false)).toEqual(queue);
    expect(othersNotReviewed(queue, A)).toEqual({ count: 1, atLeast: false });
  });

  it('keeps the count of the other pages through a mark', () => {
    expect(withReviewMark({ order: [A, B], open: [A, B], beyond: 7 }, A, true)).toEqual({ order: [A, B], open: [B], beyond: 7 });
  });

  it('counts the others on the other pages too, and says "at least" when the current one may be among them', () => {
    const queue = { order: [A, B, C], open: [A, C], beyond: 10 };
    expect(othersNotReviewed(queue, A)).toEqual({ count: 11, atLeast: false });
    // B is on the page read, and reviewed: the count is exact.
    expect(othersNotReviewed(queue, B)).toEqual({ count: 12, atLeast: false });
    // ZZ is not on the page read: it may be one of the ten.
    expect(othersNotReviewed(queue, ZZ)).toEqual({ count: 11, atLeast: true });
    expect(othersNotReviewed(q([A], []), ZZ)).toEqual({ count: 0, atLeast: false });
  });

  it('reads only a well-formed queue from router state', () => {
    expect(reviewQueueFrom({ reviewQueue: { order: [A, B], open: [B, X] } })).toEqual(q([A, B], [B]));
    expect(reviewQueueFrom({ reviewQueue: { order: [A, B], open: [B], beyond: 4 } })).toEqual({ order: [A, B], open: [B], beyond: 4 });
    for (const beyond of [0, -1, 1.5, '4', Number.MAX_VALUE, null]) {
      expect(reviewQueueFrom({ reviewQueue: { order: [A], open: [A], beyond } })).toEqual(q([A], [A]));
    }
    expect(reviewQueueFrom(null)).toBeNull();
    expect(reviewQueueFrom({ listSearch: '?x=1' })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: A, open: [] } })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: [1], open: [] } })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: Array.from({ length: REVIEW_QUEUE_MAX + 1 }, (_, i) => uuid(i)), open: [] } })).toBeNull();
  });

  it.each(['../settings', 'x?tab=profile', 'c-2', '', `${A}/`, `${A}?tab=profile`, ` ${A}`, 'a'.repeat(36)])(
    'rejects the whole queue when one id is not an id: %j',
    (crafted) => {
      expect(isReviewId(crafted)).toBe(false);
      expect(reviewQueueFrom({ reviewQueue: { order: [A, crafted], open: [A] } })).toBeNull();
      expect(reviewQueueFrom({ reviewQueue: { order: [A, B], open: [crafted] } })).toBeNull();
    },
  );

  it('takes ids of either case', () => {
    expect(isReviewId(A.toUpperCase())).toBe(true);
    expect(isReviewId('11111111-2222-4333-8444-555555555555')).toBe(true);
  });
});
