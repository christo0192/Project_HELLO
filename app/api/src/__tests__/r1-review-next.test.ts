/**
 * M045 S10: "Next not reviewed" on the R1 review page, answered by the server (lib/r1/review-next.ts,
 * GET /api/interview-rounds/review-next), reproducing what pull request #551 shipped in the browser
 * (web/src/pages/R1ReviewPage.tsx with web/src/lib/review-queue.ts). The acceptance list of design 3m,
 * for the R1 list:
 *   1. one target per round, keyed by the round id the page uses;
 *   2. ids are UUIDs: a current id of any other shape is a 400; a queue holding one is no queue;
 *   3. a round with nothing to review is never a target (the walk covers the "Not reviewed" view only);
 *   4. the walk reads one 50-round page of that view; the answer says "at least N others" and "more on
 *      other pages" exactly as #551 did;
 *   5. the page is read from the R1 list's query (view, sort, page, dry runs) as #551 read it;
 *   6. the current round is never the target; past the last open round of a 50-round block the walk
 *      continues on the view's next block (row 50 to row 51), and wraps to the first only at the true
 *      end of the view (#551 wrapped inside the block: the one deliberate change);
 *   7. (the old router-state reader stays in the web for one release: nothing here.)
 */
import { describe, expect, it, vi } from 'vitest';
import { nextNotReviewedOf, othersNotReviewedOf, r1ReviewNextRead, readR1ReviewNext } from '../lib/r1/review-next.js';
import { readR1Queue, type R1QueueRound } from '../lib/r1/queue.js';

vi.mock('../lib/r1/queue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/r1/queue.js')>()),
  readR1Queue: vi.fn(),
}));
const readQueue = vi.mocked(readR1Queue);

const r = (n: number) => `1c000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, D, ZZ] = [r(1), r(2), r(3), r(4), r(99)];

describe('the walk, as review-queue.ts walks it', () => {
  it('6: the next open round after the current one, wrapping once, never the current one', () => {
    const q = { order: [A, B, C, D], open: [A, C, D] };
    expect(nextNotReviewedOf(q, A)).toBe(C);
    expect(nextNotReviewedOf(q, C)).toBe(D);
    expect(nextNotReviewedOf(q, D)).toBe(A);
    expect(nextNotReviewedOf({ order: [A, B], open: [B] }, B)).toBeNull();
    // 4: a round not on the page starts the walk at the top.
    expect(nextNotReviewedOf(q, ZZ)).toBe(A);
    expect(nextNotReviewedOf({ order: [], open: [] }, A)).toBeNull();
  });

  it('4: others, exact on the page; "at least" when rounds lie beyond and the current one is not on the page', () => {
    expect(othersNotReviewedOf({ order: [A, B], open: [A, B] }, A)).toEqual({ count: 1, atLeast: false });
    const q = { order: [A, B, C], open: [A, C], beyond: 10 };
    expect(othersNotReviewedOf(q, A)).toEqual({ count: 11, atLeast: false });
    expect(othersNotReviewedOf(q, B)).toEqual({ count: 12, atLeast: false });
    expect(othersNotReviewedOf(q, ZZ)).toEqual({ count: 11, atLeast: true });
    expect(othersNotReviewedOf({ order: [A], open: [] }, ZZ)).toEqual({ count: 0, atLeast: false });
  });
});

describe('5: the page of the "Not reviewed" view, from the list\'s query', () => {
  it('from that view: its sort, its dry-run setting, the 50-round page holding the 25-round list page', () => {
    expect(r1ReviewNextRead({})).toEqual({ sort: 'oldest', page: 1, includeDryRuns: false });
    expect(r1ReviewNextRead({ view: 'to-review', sort: 'newest', page: '2', dry_runs: 'include' })).toEqual({ sort: 'newest', page: 1, includeDryRuns: true });
    expect(r1ReviewNextRead({ view: 'to-review', page: '3' })).toEqual({ sort: 'oldest', page: 2, includeDryRuns: false });
    expect(r1ReviewNextRead({ view: 'to-review', page: '0' })).toEqual({ sort: 'oldest', page: 1, includeDryRuns: false });
    // An unknown view reads as "to-review", as the list reads it.
    expect(r1ReviewNextRead({ view: 'bogus', sort: 'newest' })).toEqual({ sort: 'newest', page: 1, includeDryRuns: false });
  });

  it('from any other view: the first page, oldest first, no dry runs', () => {
    for (const view of ['in-progress', 'reviewed', 'all']) {
      expect(r1ReviewNextRead({ view, sort: 'newest', page: '9', dry_runs: 'include' })).toEqual({ sort: 'oldest', page: 1, includeDryRuns: false });
    }
  });
});

describe('readR1ReviewNext over the queue read', () => {
  const round = (id: string, mark: unknown = null) => ({ id, review_mark: mark }) as unknown as R1QueueRound;
  const actor = { id: 'x', appRole: 'admin' as const, active: true };

  it('3 and 4: reads 50 rounds of "to-review"; open = unmarked rounds; beyond from the view\'s count', async () => {
    const spy = readQueue.mockReset().mockResolvedValue({
      kind: 'ok',
      body: { view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 60, rounds: [round(A), round(B), round(C)], counts: { 'to-review': 60, 'in-progress': 0, reviewed: 0, all: 60 } },
    });
    const out = await readR1ReviewNext({} as never, actor, { view: 'to-review', page: '2' }, B);
    expect(spy).toHaveBeenCalledWith({}, actor, expect.objectContaining({ view: 'to-review', pageSize: 50, page: 1, search: '' }), expect.any(Number));
    expect(out).toEqual({ kind: 'ok', body: { available: true, next_id: C, others_not_reviewed: 59, at_least: false, beyond: true, current_open: true } });
    const away = await readR1ReviewNext({} as never, actor, {}, ZZ);
    expect(away).toEqual({ kind: 'ok', body: { available: true, next_id: A, others_not_reviewed: 59, at_least: true, beyond: true, current_open: false } });
  });

  it('6: past the last open round of its block, the walk goes on to the next block, and wraps only at the true end', async () => {
    const counts = { 'to-review': 60, 'in-progress': 0, reviewed: 0, all: 60 };
    const D2 = r(51);
    readQueue.mockReset().mockImplementation(async (_db, _actor, q) => ({
      kind: 'ok',
      body: q.page === 1
        ? { view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 60, rounds: [round(A), round(B), round(C)], counts }
        : { view: 'to-review', sort: 'oldest', page: 2, page_size: 50, total: 60, rounds: [round(D2), round(D)], counts },
    }));
    // C is the last of block 1: the next is the first of block 2.
    expect(await readR1ReviewNext({} as never, actor, {}, C)).toMatchObject({ kind: 'ok', body: { next_id: D2 } });
    expect(readQueue).toHaveBeenLastCalledWith({}, actor, expect.objectContaining({ page: 2 }), expect.any(Number));
    // D is the last of the last block: the walk wraps to the first round of the view.
    expect(await readR1ReviewNext({} as never, actor, { view: 'to-review', page: '3' }, D)).toMatchObject({ kind: 'ok', body: { next_id: A } });
    expect(readQueue).toHaveBeenLastCalledWith({}, actor, expect.objectContaining({ page: 1 }), expect.any(Number));
  });

  it('a single block wraps inside itself, as #551 did', async () => {
    readQueue.mockReset().mockResolvedValue({
      kind: 'ok',
      body: { view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 3, rounds: [round(A), round(B), round(C)], counts: { 'to-review': 3, 'in-progress': 0, reviewed: 0, all: 3 } },
    });
    expect(await readR1ReviewNext({} as never, actor, {}, C)).toMatchObject({ kind: 'ok', body: { next_id: A, others_not_reviewed: 2 } });
    expect(readQueue).toHaveBeenCalledTimes(1);
  });

  it('no counts (marks unavailable), or an id that is not a UUID: no walk at all', async () => {
    readQueue.mockReset().mockResolvedValueOnce({
      kind: 'ok', body: { view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 1, rounds: [round(A)] },
    }).mockResolvedValueOnce({
      kind: 'ok', body: { view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 1, rounds: [round('nope')], counts: { 'to-review': 1, 'in-progress': 0, reviewed: 0, all: 1 } },
    });
    const none = { kind: 'ok', body: { available: false, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: false } };
    expect(await readR1ReviewNext({} as never, actor, {}, A)).toEqual(none);
    expect(await readR1ReviewNext({} as never, actor, {}, A)).toEqual(none);
  });

  it('a refused or failed queue read is passed on', async () => {
    readQueue.mockReset().mockResolvedValueOnce({ kind: 'forbidden' }).mockResolvedValueOnce({ kind: 'unavailable' });
    expect(await readR1ReviewNext({} as never, actor, {}, A)).toEqual({ kind: 'forbidden' });
    expect(await readR1ReviewNext({} as never, actor, {}, A)).toEqual({ kind: 'unavailable' });
  });
});
