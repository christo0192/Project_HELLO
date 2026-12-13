/**
 * M045 S11: the Candidates page's two reads in server mode. Rows and counts asked in parallel, a newer
 * read cancelling the older, an out-of-order answer never winning, page numbers to row 2,000 and then
 * keyset, a page past the end opening the last one, a query the server cannot filter handed back to
 * the legacy list, and `pending_refresh` asked once more.
 *
 * Every id here is made up.
 */
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CandidateListView } from '../components/talent/candidateFilters';

const page = vi.fn();
const facets = vi.fn();
vi.mock('./candidate-list-server', async () => {
  const actual = await vi.importActual<typeof import('./candidate-list-server')>('./candidate-list-server');
  return {
    ...actual,
    fetchCandidatePage: (...args: unknown[]) => page(...args),
    fetchCandidateFacets: (...args: unknown[]) => facets(...args),
  };
});

import { useServerCandidateList } from './useServerCandidateList';
import { isUnsupportedListQuery, resetServerListForTests, ServerListUnsupported } from './candidate-list-server';
import { createAppQueryClient } from './query/client';
import { isSearchedCandidateListKey, queryKeys, queryPrefix } from './query/keys';

const cid = (i: number) => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: cid(from + i), skills: [] }));
const answer = (over: Record<string, unknown> = {}) => ({
  rows: rows(1, 10), page: 1, size: 10, total: 25, total_capped: false, has_more: true, capped: false,
  page_limit: 200, anchor_missing: false, facts_as_of: null, pending_refresh: 0, ...over,
});
const counts = (over: Record<string, unknown> = {}) => ({ total: 25, visible: 25, pending_refresh: 0, ...over });

const view = (over: Partial<CandidateListView> = {}): CandidateListView => ({ page: 1, size: 10, sort: null, dir: 'desc', ...over });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  page.mockReset();
  facets.mockReset();
  resetServerListForTests();
});
afterEach(() => {
  vi.useRealTimers();
  resetServerListForTests();
});

describe('useServerCandidateList', () => {
  it('asks nothing while off (legacy mode, or a job waiting for the jobs read)', () => {
    renderHook(() => useServerCandidateList({ enabled: false, filterQuery: '', view: view(), userKey: 'u', unsupportedKey: '' }));
    expect(page).not.toHaveBeenCalled();
    expect(facets).not.toHaveBeenCalled();
  });

  it('asks rows and counts in parallel, and a page turn asks only rows', async () => {
    page.mockResolvedValue(answer());
    facets.mockResolvedValue(counts());
    const { result, rerender } = renderHook((props: { v: CandidateListView }) =>
      useServerCandidateList({ enabled: true, filterQuery: 'status=new', view: props.v, userKey: 'u', unsupportedKey: 'status=new' }), { initialProps: { v: view() } });
    expect(page).toHaveBeenCalledTimes(1);
    expect(facets).toHaveBeenCalledTimes(1);
    expect(String(facets.mock.calls[0]![0])).toBe('status=new');
    await waitFor(() => expect(result.current.page.answer?.total).toBe(25));
    expect(result.current.facets.answer?.total).toBe(25);
    rerender({ v: view({ page: 2 }) });
    expect(page).toHaveBeenCalledTimes(2);
    expect(String(page.mock.calls[1]![0])).toBe('status=new&page=2');
    expect(facets).toHaveBeenCalledTimes(1);
  });

  it('cancels the read in flight, and an older answer arriving last never replaces the newer one', async () => {
    const first = deferred<ReturnType<typeof answer>>();
    const second = deferred<ReturnType<typeof answer>>();
    page.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    facets.mockResolvedValue(counts());
    const { result, rerender } = renderHook((props: { q: string }) =>
      useServerCandidateList({ enabled: true, filterQuery: props.q, view: view(), userKey: 'u', unsupportedKey: props.q }), { initialProps: { q: 'q=ma' } });
    rerender({ q: 'q=made' });
    const firstSignal = page.mock.calls[0]![2] as AbortSignal;
    expect(firstSignal.aborted).toBe(true);
    await act(async () => second.resolve(answer({ total: 2, rows: rows(50, 2) })));
    await act(async () => first.resolve(answer({ total: 99 })));
    expect(result.current.page.answer?.total).toBe(2);
    expect(result.current.page.answer?.rows[0]!.id).toBe(cid(50));
  });

  it('keeps the last answer on screen while the next one is read, marked loading', async () => {
    page.mockResolvedValueOnce(answer({ total: 25 }));
    facets.mockResolvedValue(counts());
    const { result, rerender } = renderHook((props: { q: string }) =>
      useServerCandidateList({ enabled: true, filterQuery: props.q, view: view(), userKey: 'u', unsupportedKey: props.q }), { initialProps: { q: '' } });
    await waitFor(() => expect(result.current.page.answer?.total).toBe(25));
    page.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ q: 'status=new' });
    expect(result.current.page.loading).toBe(true);
    expect(result.current.page.answer?.total).toBe(25);
  });

  it('a page past the end opens the last page (as the legacy pager shows it)', async () => {
    page.mockResolvedValueOnce(answer({ rows: [], total: 25, page: 9 })).mockResolvedValueOnce(answer({ rows: rows(21, 5), page: 3, has_more: false }));
    facets.mockResolvedValue(counts());
    const { result } = renderHook(() => useServerCandidateList({ enabled: true, filterQuery: '', view: view({ page: 9 }), userKey: 'u', unsupportedKey: '' }));
    await waitFor(() => expect(result.current.page.effectivePage).toBe(3));
    expect(String(page.mock.calls[1]![0])).toBe('page=3');
  });

  it('past row 2,000 reads each page after the last row of the page before (keyset)', async () => {
    facets.mockResolvedValue(counts({ total: 5000, visible: 5000 }));
    page.mockResolvedValueOnce(answer({ rows: rows(1991, 10), page: 200, total: 5000 }));
    const { result, rerender } = renderHook((props: { v: CandidateListView }) =>
      useServerCandidateList({ enabled: true, filterQuery: '', view: props.v, userKey: 'u', unsupportedKey: '' }), { initialProps: { v: view({ page: 200 }) } });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(200));
    page.mockResolvedValueOnce(answer({ rows: rows(2001, 10), page: null, total: 5000 }));
    rerender({ v: view({ page: 201 }) });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(201));
    expect(page.mock.calls[1]![1]).toEqual({ after: cid(2000) });
    expect(new URLSearchParams(page.mock.calls[1]![0] as URLSearchParams).has('page')).toBe(false);
  });

  it('keeps the last known total when a page is answered without one (total: null)', async () => {
    facets.mockResolvedValue(counts({ total: 5000 }));
    page.mockResolvedValueOnce(answer({ rows: rows(1, 10), total: 5000 }));
    const { result, rerender } = renderHook((props: { v: CandidateListView }) =>
      useServerCandidateList({ enabled: true, filterQuery: '', view: props.v, userKey: 'u', unsupportedKey: '' }), { initialProps: { v: view() } });
    await waitFor(() => expect(result.current.page.answer?.total).toBe(5000));
    page.mockResolvedValueOnce(answer({ rows: rows(11, 10), total: null, page: 2 }));
    rerender({ v: view({ page: 2 }) });
    await waitFor(() => expect(result.current.page.answer?.rows[0]!.id).toBe(cid(11)));
    expect(result.current.page.answer?.total).toBe(5000);
  });

  it('a page past row 2,000 with no way to reach it (a reload) opens the last numbered page', async () => {
    facets.mockResolvedValue(counts({ total: 5000 }));
    page.mockResolvedValue(answer({ rows: rows(1991, 10), page: 200, total: 5000 }));
    const { result } = renderHook(() => useServerCandidateList({ enabled: true, filterQuery: 'status=queued', view: view({ page: 250 }), userKey: 'u', unsupportedKey: 'status=queued' }));
    await waitFor(() => expect(result.current.page.effectivePage).toBe(200));
    expect(String(page.mock.calls[0]![0])).toBe('status=queued&page=200');
  });

  it('S1: once the page is rewritten to the page shown, that address takes the answer without asking again', async () => {
    facets.mockResolvedValue(counts({ total: 5000 }));
    page.mockResolvedValue(answer({ rows: rows(1991, 10), page: 200, total: 5000 }));
    const { result, rerender } = renderHook((props: { v: CandidateListView }) =>
      useServerCandidateList({ enabled: true, filterQuery: '', view: props.v, userKey: 'u', unsupportedKey: '' }), { initialProps: { v: view({ page: 201 }) } });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(200));
    expect(page).toHaveBeenCalledTimes(1);
    // The page writes page=200 to its address: no second read, the same rows.
    rerender({ v: view({ page: 200 }) });
    await waitFor(() => expect(result.current.page.answerKey).toBe(result.current.pageKey));
    expect(page).toHaveBeenCalledTimes(1);
    expect(result.current.page.answer?.rows[0]!.id).toBe(cid(1991));
    // Next from there reads after the last row shown.
    page.mockResolvedValueOnce(answer({ rows: rows(2001, 10), page: null, total: 5000 }));
    rerender({ v: view({ page: 201 }) });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(201));
    expect(page.mock.calls[1]![1]).toEqual({ after: cid(2000) });
  });

  it('S2: a link past row 2,000 on a list that now has fewer rows lands on its last page', async () => {
    facets.mockResolvedValue(counts({ total: 25 }));
    page.mockResolvedValueOnce(answer({ rows: [], page: 200, total: 25 })).mockResolvedValueOnce(answer({ rows: rows(21, 5), page: 3, has_more: false }));
    const { result } = renderHook(() => useServerCandidateList({ enabled: true, filterQuery: '', view: view({ page: 260 }), userKey: 'u', unsupportedKey: '' }));
    await waitFor(() => expect(result.current.page.effectivePage).toBe(3));
    expect(String(page.mock.calls[0]![0])).toBe('page=200');
    expect(String(page.mock.calls[1]![0])).toBe('page=3');
    expect(result.current.page.answer?.rows).toHaveLength(5);
  });

  it('S2: a keyset page whose rows were removed lands on the last numbered page', async () => {
    facets.mockResolvedValue(counts({ total: 5000 }));
    page.mockResolvedValueOnce(answer({ rows: rows(1991, 10), page: 200, total: 5000 }));
    const { result, rerender } = renderHook((props: { v: CandidateListView }) =>
      useServerCandidateList({ enabled: true, filterQuery: '', view: props.v, userKey: 'u2', unsupportedKey: '' }), { initialProps: { v: view({ page: 200 }) } });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(200));
    page.mockResolvedValueOnce(answer({ rows: [], page: null, total: 2000, has_more: false }))
      .mockResolvedValueOnce(answer({ rows: rows(1991, 10), page: 200, total: 2000, has_more: false }));
    rerender({ v: view({ page: 201 }) });
    await waitFor(() => expect(result.current.page.effectivePage).toBe(200));
    expect(page.mock.calls[1]![1]).toEqual({ after: cid(2000) });
    expect(String(page.mock.calls[2]![0])).toBe('page=200');
    expect(result.current.page.answer?.rows).toHaveLength(10);
  });

  it('S4: a counts failure stays until a read succeeds (not taken down and put back on every read)', async () => {
    page.mockResolvedValue(answer());
    facets.mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));
    const { result, rerender } = renderHook((props: { q: string }) =>
      useServerCandidateList({ enabled: true, filterQuery: props.q, view: view(), userKey: 'u', unsupportedKey: props.q }), { initialProps: { q: 'q=a' } });
    await waitFor(() => expect(result.current.facets.error).not.toBeNull());
    const seen: Array<string | null> = [];
    facets.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ q: 'q=ab' });
    seen.push(result.current.facets.error);
    expect(seen).toEqual([result.current.facets.error]);
    expect(result.current.facets.error).not.toBeNull();
    expect(result.current.facets.loading).toBe(true);
    facets.mockResolvedValueOnce(counts());
    rerender({ q: 'q=abc' });
    await waitFor(() => expect(result.current.facets.error).toBeNull());
  });

  it('a filter the server cannot apply (422) hands that query to the legacy list and keeps nothing', async () => {
    page.mockRejectedValue(new ServerListUnsupported());
    facets.mockRejectedValue(new ServerListUnsupported());
    const { result, rerender } = renderHook((props: { q: string }) =>
      useServerCandidateList({ enabled: true, filterQuery: props.q, view: view(), userKey: 'u', unsupportedKey: props.q }), { initialProps: { q: 'rubric=x' } });
    await waitFor(() => expect(isUnsupportedListQuery('rubric=x')).toBe(true));
    expect(result.current.page.error).toBeNull();
    expect(result.current.facets.error).toBeNull();
    page.mockResolvedValue(answer());
    facets.mockResolvedValue(counts());
    rerender({ q: 'status=new' });
    await waitFor(() => expect(result.current.page.answer?.total).toBe(25));
    expect(isUnsupportedListQuery('status=new')).toBe(false);
  });

  it('shows a failed read as copy, and Retry asks again', async () => {
    page.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));
    facets.mockResolvedValue(counts());
    const { result } = renderHook(() => useServerCandidateList({ enabled: true, filterQuery: '', view: view(), userKey: 'u', unsupportedKey: '' }));
    await waitFor(() => expect(result.current.page.error).not.toBeNull());
    expect(result.current.facets.error).toBeNull();
    page.mockResolvedValue(answer());
    act(() => result.current.reloadPage());
    await waitFor(() => expect(result.current.page.answer?.total).toBe(25));
    expect(result.current.page.error).toBeNull();
  });

  it('asks once more two seconds after an answer that is still catching up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    page.mockResolvedValue(answer({ pending_refresh: 3 }));
    facets.mockResolvedValue(counts({ pending_refresh: 3 }));
    const { result } = renderHook(() => useServerCandidateList({ enabled: true, filterQuery: '', view: view(), userKey: 'u', unsupportedKey: '' }));
    await waitFor(() => expect(result.current.pending).toBe(3));
    expect(result.current.pendingState).toBe('updating');
    expect(page).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    await waitFor(() => expect(page).toHaveBeenCalledTimes(2));
    expect(facets).toHaveBeenCalledTimes(2);
    // Still behind after the one re-ask: said quietly, never asked again on its own.
    await waitFor(() => expect(result.current.pendingState).toBe('behind'));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(page).toHaveBeenCalledTimes(2);
  });
});

describe('the Rubric group held per key (S11b review M1, M2, N3)', () => {
  const group = (rated: number) => ({ role_id: 'r1', rated_total: rated, earlier_version: 0, metrics: [{ key: 'communication', counts: { '1': 0, '2': 0, '3': 1, '4': rated - 1 } }] });
  const skipped = { role_id: 'r1', skipped: true };
  type Props = { q: string; g: string | null };
  const mount = (initial: Props) =>
    renderHook((props: Props) =>
      useServerCandidateList({ enabled: true, filterQuery: props.q, view: view(), userKey: 'u', unsupportedKey: props.q, rubricGroupKey: props.g }), { initialProps: initial });
  /** Whether each counts read asked the server to skip the group (the request log). */
  const skips = () => facets.mock.calls.map((call) => Boolean((call[2] as { skipGroup?: boolean } | undefined)?.skipGroup));

  it('exposes only the current key\'s group, never another address\'s answer', async () => {
    page.mockResolvedValue(answer());
    facets.mockResolvedValueOnce(counts({ rubric: group(4) }));
    const { result, rerender } = mount({ q: 'job=a', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(4));
    // Job B: its counts are out; A's group is never shown for B.
    facets.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ q: 'job=b', g: 'B' });
    expect(result.current.rubricGroup).toBeNull();
    // All jobs: no group.
    facets.mockResolvedValueOnce(counts({ rubric: null }));
    rerender({ q: '', g: null });
    expect(result.current.rubricGroup).toBeNull();
    // Back to A: its held group at once.
    facets.mockResolvedValueOnce(counts({ rubric: skipped }));
    rerender({ q: 'job=a', g: 'A' });
    expect(result.current.rubricGroup?.rated_total).toBe(4);
    await waitFor(() => expect(result.current.facets.answerKey).toBe(result.current.facetsKey));
    expect(skips()).toEqual([false, false, false, true]);
  });

  it('M2c: a held group older than a minute is counted again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    page.mockResolvedValue(answer());
    facets.mockResolvedValueOnce(counts({ rubric: group(4) }));
    const { result, rerender } = mount({ q: 'job=a', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(4));
    facets.mockResolvedValueOnce(counts({ rubric: skipped }));
    rerender({ q: 'job=a&status=new', g: 'A' });
    await waitFor(() => expect(facets).toHaveBeenCalledTimes(2));
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    facets.mockResolvedValueOnce(counts({ rubric: group(5) }));
    rerender({ q: 'job=a&status=screened', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(5));
    expect(skips()).toEqual([false, true, false]);
  });

  it('M2b: a group whose answer was still catching up is not reused', async () => {
    page.mockResolvedValue(answer());
    facets.mockResolvedValueOnce(counts({ rubric: group(4), pending_refresh: 2 }));
    const { result, rerender } = mount({ q: 'job=a', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(4));
    facets.mockResolvedValueOnce(counts({ rubric: group(6) }));
    rerender({ q: 'job=a&status=new', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(6));
    // Settled now: the next read may skip it.
    facets.mockResolvedValueOnce(counts({ rubric: skipped }));
    rerender({ q: 'job=a&status=screened', g: 'A' });
    await waitFor(() => expect(facets).toHaveBeenCalledTimes(3));
    expect(skips()).toEqual([false, false, true]);
    expect(result.current.rubricGroup?.rated_total).toBe(6);
  });

  it('M2a: the re-ask after "still catching up" counts the group in full', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    page.mockResolvedValueOnce(answer({ pending_refresh: 3 })).mockResolvedValue(answer());
    facets.mockResolvedValueOnce(counts({ rubric: group(4) })).mockResolvedValueOnce(counts({ rubric: group(7) }));
    const { result } = mount({ q: 'job=a', g: 'A' });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(4));
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    await waitFor(() => expect(result.current.rubricGroup?.rated_total).toBe(7));
    expect(skips()).toEqual([false, false]);
  });

  it('N3: a counts error is marked with the address it was read for', async () => {
    page.mockResolvedValue(answer());
    facets.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));
    const { result, rerender } = mount({ q: 'status=new', g: null });
    await waitFor(() => expect(result.current.facets.error).not.toBeNull());
    expect(result.current.facets.errorKey).toBe(result.current.facetsKey);
    facets.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ q: 'job=a', g: 'A' });
    // The old failure stays on screen, but it is not this address's.
    expect(result.current.facets.error).not.toBeNull();
    expect(result.current.facets.errorKey).not.toBe(result.current.facetsKey);
  });
});

describe('a searched answer is held for the visit only (pull request 580 review, privacy)', () => {
  const wrapperFor = (client: QueryClient) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return createElement(QueryClientProvider, { client }, children);
    };
  const prefix = queryPrefix('', 'none');

  it('recognises a server list key with a typed search term, and nothing else', () => {
    const v = { size: 10, sort: null, dir: 'desc', page: 1 };
    expect(isSearchedCandidateListKey(queryKeys.candidatePage(prefix, 'q=sam', v))).toBe(true);
    expect(isSearchedCandidateListKey(queryKeys.candidateFacets(prefix, 'status=new&q=sam'))).toBe(true);
    expect(isSearchedCandidateListKey(queryKeys.candidatePage(prefix, 'status=new', v))).toBe(false);
    expect(isSearchedCandidateListKey(queryKeys.candidateFacets(prefix, ''))).toBe(false);
    expect(isSearchedCandidateListKey(queryKeys.candidateList(prefix, null))).toBe(false);
    expect(isSearchedCandidateListKey(queryKeys.candidate(prefix, 'q=sam'))).toBe(false);
  });

  it('keeps a searched answer while the page is open, forgets it when the page goes, and keeps an unsearched one', async () => {
    const client = createAppQueryClient();
    page.mockResolvedValue(answer());
    facets.mockResolvedValue(counts());
    const searched = renderHook(
      () => useServerCandidateList({ enabled: true, filterQuery: 'q=sam', view: view(), userKey: 'u', unsupportedKey: 'q=sam' }),
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(searched.result.current.page.answer?.total).toBe(25));
    await waitFor(() => expect(searched.result.current.facets.answer?.total).toBe(25));
    const pageKey = queryKeys.candidatePage(prefix, 'q=sam', { size: 10, sort: null, dir: 'desc', page: 1 });
    const facetsKey = queryKeys.candidateFacets(prefix, 'q=sam');
    expect(client.getQueryData(pageKey)).toBeDefined();
    expect(client.getQueryData(facetsKey)).toBeDefined();
    searched.unmount();
    expect(client.getQueryData(pageKey)).toBeUndefined();
    expect(client.getQueryData(facetsKey)).toBeUndefined();

    const plain = renderHook(
      () => useServerCandidateList({ enabled: true, filterQuery: 'status=new', view: view(), userKey: 'u', unsupportedKey: 'status=new' }),
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(plain.result.current.page.answer?.total).toBe(25));
    await waitFor(() => expect(plain.result.current.facets.answer?.total).toBe(25));
    plain.unmount();
    expect(client.getQueryData(queryKeys.candidatePage(prefix, 'status=new', { size: 10, sort: null, dir: 'desc', page: 1 }))).toBeDefined();
    expect(client.getQueryData(queryKeys.candidateFacets(prefix, 'status=new'))).toBeDefined();
    // An unsearched revisit still paints the held answer at once and asks nothing.
    const calls = page.mock.calls.length;
    const again = renderHook(
      () => useServerCandidateList({ enabled: true, filterQuery: 'status=new', view: view(), userKey: 'u', unsupportedKey: 'status=new' }),
      { wrapper: wrapperFor(client) },
    );
    expect(again.result.current.page.answer?.total).toBe(25);
    expect(page.mock.calls.length).toBe(calls);
    again.unmount();
    client.clear();
  });

  it('a searched read still in flight when the page goes is cancelled and nothing is kept', async () => {
    const client = createAppQueryClient();
    const pending = deferred<ReturnType<typeof answer>>();
    page.mockReturnValue(pending.promise);
    facets.mockResolvedValue(counts());
    const searched = renderHook(
      () => useServerCandidateList({ enabled: true, filterQuery: 'q=sam', view: view(), userKey: 'u', unsupportedKey: 'q=sam' }),
      { wrapper: wrapperFor(client) },
    );
    const signal = page.mock.calls[0]![2] as AbortSignal;
    searched.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(answer()));
    expect(client.getQueryCache().findAll({ predicate: (query) => isSearchedCandidateListKey(query.queryKey) })).toEqual([]);
    client.clear();
  });
});
