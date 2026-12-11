import { describe, expect, it } from 'vitest';
import { REVIEW_QUEUE_MAX, nextNotReviewed, othersNotReviewed, reviewQueueFrom, reviewQueueOf, withReviewMark } from './review-queue';

const q = (order: string[], open: string[]) => ({ order, open });

describe('the review queue', () => {
  it('is built from a list in its order, with the not-reviewed rows', () => {
    expect(
      reviewQueueOf([
        { id: 'a', review_state: 'reviewed' },
        { id: 'b', review_state: 'not_reviewed' },
        { id: 'c', review_state: null },
        { id: 'd', review_state: 'not_reviewed' },
      ]),
    ).toEqual(q(['a', 'b', 'c', 'd'], ['b', 'd']));
  });

  it('finds the next one after the current, wrapping once, never the current itself', () => {
    const queue = q(['a', 'b', 'c', 'd'], ['a', 'c', 'd']);
    expect(nextNotReviewed(queue, 'a')).toBe('c');
    expect(nextNotReviewed(queue, 'c')).toBe('d');
    expect(nextNotReviewed(queue, 'd')).toBe('a');
    expect(nextNotReviewed(q(['a', 'b'], ['b']), 'b')).toBeNull();
    // A current one the list does not hold (opened from elsewhere): the first not reviewed.
    expect(nextNotReviewed(queue, 'zz')).toBe('a');
    expect(nextNotReviewed(q([], []), 'a')).toBeNull();
  });

  it('takes a mark and an undo for an id the list holds, and nothing for one it does not', () => {
    const queue = q(['a', 'b', 'c'], ['a', 'b']);
    expect(withReviewMark(queue, 'a', true)).toEqual(q(['a', 'b', 'c'], ['b']));
    expect(withReviewMark(queue, 'c', false).open).toEqual(['a', 'b', 'c']);
    // An undo puts it back at its place in the list, and an unchanged state hands back the same queue.
    expect(withReviewMark(q(['a', 'b', 'c'], ['a', 'c']), 'b', false).open).toEqual(['a', 'b', 'c']);
    expect(withReviewMark(queue, 'a', false)).toBe(queue);
    expect(withReviewMark(queue, 'c', true)).toBe(queue);
    expect(withReviewMark(queue, 'zz', false)).toEqual(queue);
    expect(othersNotReviewed(queue, 'a')).toBe(1);
  });

  it('reads only a well-formed queue from router state', () => {
    expect(reviewQueueFrom({ reviewQueue: { order: ['a', 'b'], open: ['b', 'x'] } })).toEqual(q(['a', 'b'], ['b']));
    expect(reviewQueueFrom(null)).toBeNull();
    expect(reviewQueueFrom({ listSearch: '?x=1' })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: 'a', open: [] } })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: [1], open: [] } })).toBeNull();
    expect(reviewQueueFrom({ reviewQueue: { order: Array.from({ length: REVIEW_QUEUE_MAX + 1 }, (_, i) => `id-${i}`), open: [] } })).toBeNull();
  });
});
