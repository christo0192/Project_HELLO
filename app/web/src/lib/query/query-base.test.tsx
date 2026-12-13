/**
 * M045 S14: the data cache's base — keys and their prefix, the client's refusal handling, a revisit
 * inside the fresh window, and the non-caching fallback outside the provider.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api-client';
import { createAppQueryClient, dropQueryCache, isAccessRefusal, QUERY_DEFAULTS } from './client';
import { areaKeys, FRESH, GC_TIME_MS, queryKeys, queryPrefix } from './keys';
import { useAppQuery } from './scope';

const clients: QueryClient[] = [];
function newClient(): QueryClient {
  const client = createAppQueryClient();
  clients.push(client);
  return client;
}
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
});

function Reader({ queryKey, read, staleTime }: { queryKey: readonly unknown[]; read: () => Promise<string>; staleTime: number }) {
  const query = useAppQuery<string>({ queryKey, queryFn: read, staleTime });
  if (query.error) return <p>error</p>;
  return <p>{query.data ?? 'loading'}</p>;
}

describe('keys', () => {
  it('start with the user and the role, and keep a shared viewer apart from a staff viewer', () => {
    expect(queryPrefix('user-a', 'admin')).toEqual(['u', 'user-a', 'admin']);
    expect(queryPrefix('user-a', 'viewer', true)).toEqual(['u', 'user-a', 'shared_viewer']);
    expect(queryPrefix(null, null)).toEqual(['u', '', 'none']);
    const a = queryPrefix('user-a', 'admin');
    const b = queryPrefix('user-b', 'admin');
    const aViewer = queryPrefix('user-a', 'viewer');
    for (const make of [
      (p: typeof a) => queryKeys.candidate(p, 'c1'),
      (p: typeof a) => queryKeys.candidateList(p, null),
      (p: typeof a) => queryKeys.roles(p),
      (p: typeof a) => queryKeys.dashboardSummary(p, 'legacy'),
      (p: typeof a) => queryKeys.phoneHalt(p),
    ]) {
      expect(make(a).slice(0, 3)).toEqual(a);
      expect(JSON.stringify(make(a))).not.toBe(JSON.stringify(make(b)));
      expect(JSON.stringify(make(a))).not.toBe(JSON.stringify(make(aViewer)));
    }
  });

  it('nest every list read under the candidates area and every sub-read under its candidate', () => {
    const p = queryPrefix('u1', 'interviewer');
    const root = areaKeys.candidates(p);
    for (const key of [
      queryKeys.candidateList(p, 'r1'),
      queryKeys.candidatePage(p, 'status=new', { size: 10, sort: null, dir: 'desc', page: 2 }),
      queryKeys.candidateFacets(p, 'status=new'),
      queryKeys.candidateReviewNext(p, '?status=new', 'c1'),
    ]) {
      expect(key.slice(0, root.length)).toEqual(root);
    }
    const candidate = areaKeys.candidate(p, 'c1');
    expect(queryKeys.candidateSub(p, 'c1', 'notes').slice(0, candidate.length)).toEqual(candidate);
    expect(queryKeys.dashboardIntents(p).slice(0, 4)).toEqual(areaKeys.dashboard(p));
  });

  it('two users in one tab never read each other’s answer', async () => {
    const client = newClient();
    const readA = vi.fn().mockResolvedValue('A’s rows');
    const readB = vi.fn().mockResolvedValue('B’s rows');
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <Reader queryKey={queryKeys.candidateList(queryPrefix('user-a', 'admin'), null)} read={readA} staleTime={FRESH.candidateList} />
      </QueryClientProvider>,
    );
    await screen.findByText('A’s rows');
    unmount();
    render(
      <QueryClientProvider client={client}>
        <Reader queryKey={queryKeys.candidateList(queryPrefix('user-b', 'admin'), null)} read={readB} staleTime={FRESH.candidateList} />
      </QueryClientProvider>,
    );
    expect(screen.queryByText('A’s rows')).toBeNull();
    await screen.findByText('B’s rows');
    expect(readB).toHaveBeenCalledTimes(1);
  });
});

describe('the client', () => {
  it('keeps nothing anywhere but memory, retries nothing, and holds an unused answer ten minutes', () => {
    expect(QUERY_DEFAULTS).toMatchObject({ retry: false, gcTime: GC_TIME_MS, networkMode: 'always', refetchOnWindowFocus: false, refetchOnReconnect: false });
    expect(GC_TIME_MS).toBe(600_000);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const client = newClient();
    client.setQueryData(['u', 'x', 'admin', 'candidate', 'c1'], { name: 'Someone' });
    expect(setItem).not.toHaveBeenCalled();
  });

  it('removes a key whose read is refused (403) when nothing watches it', async () => {
    const client = newClient();
    const key = queryKeys.candidate(queryPrefix('u1', 'viewer'), 'c1');
    client.setQueryData(key, 'old answer');
    await expect(client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new ApiError('forbidden', 403)), staleTime: 0 })).rejects.toThrow();
    expect(client.getQueryState(key)).toBeUndefined();
  });

  it('keeps a refused key a page still watches until the page lets go, then removes it', async () => {
    const client = newClient();
    const key = queryKeys.candidate(queryPrefix('u1', 'viewer'), 'c2');
    const read = vi.fn().mockRejectedValue(new ApiError('forbidden', 403));
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <Reader queryKey={key} read={read} staleTime={0} />
      </QueryClientProvider>,
    );
    await screen.findByText('error');
    // Removing it while watched would make the page ask again at once, and again on each refusal.
    expect(client.getQueryState(key)?.status).toBe('error');
    expect(read).toHaveBeenCalledTimes(1);
    unmount();
    expect(client.getQueryState(key)).toBeUndefined();
  });

  it('keeps an answer whose refresh failed for another reason', async () => {
    const client = newClient();
    const key = queryKeys.roles(queryPrefix('u1', 'admin'));
    client.setQueryData(key, ['role']);
    await expect(client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new ApiError('down', 503)), staleTime: 0 })).rejects.toThrow();
    expect(client.getQueryData(key)).toEqual(['role']);
  });

  it('tells a refusal from any other failure', () => {
    expect(isAccessRefusal(new ApiError('x', 401))).toBe(true);
    expect(isAccessRefusal(new ApiError('x', 403))).toBe(true);
    expect(isAccessRefusal(new ApiError('x', 404))).toBe(false);
    expect(isAccessRefusal(new Error('x'))).toBe(false);
  });

  it('drops everything and cancels what is in flight', async () => {
    const client = newClient();
    client.setQueryData(['u', 'a', 'admin', 'roles'], ['r']);
    let seenSignal: AbortSignal | null = null;
    const inFlight = client.fetchQuery({
      queryKey: ['u', 'a', 'admin', 'candidate', 'c9'],
      queryFn: ({ signal }) => {
        seenSignal = signal;
        return new Promise<string>(() => undefined);
      },
    });
    inFlight.catch(() => undefined);
    dropQueryCache(client);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect((seenSignal as AbortSignal | null)?.aborted).toBe(true);
  });
});

describe('a revisit', () => {
  it('inside the fresh window shows the held answer at once and makes no request', async () => {
    const client = newClient();
    const key = queryKeys.candidate(queryPrefix('u1', 'admin'), 'c1');
    const read = vi.fn().mockResolvedValue('the record');
    const first = render(
      <QueryClientProvider client={client}>
        <Reader queryKey={key} read={read} staleTime={FRESH.candidate} />
      </QueryClientProvider>,
    );
    await screen.findByText('the record');
    first.unmount();
    render(
      <QueryClientProvider client={client}>
        <Reader queryKey={key} read={read} staleTime={FRESH.candidate} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('the record')).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('after the fresh window shows the held answer and reads again behind it', async () => {
    const client = newClient();
    const key = queryKeys.candidate(queryPrefix('u1', 'admin'), 'c1');
    const read = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
    const first = render(
      <QueryClientProvider client={client}>
        <Reader queryKey={key} read={read} staleTime={FRESH.candidate} />
      </QueryClientProvider>,
    );
    await screen.findByText('first');
    first.unmount();
    const state = client.getQueryCache().find({ queryKey: key, exact: true });
    state?.setState({ ...state.state, dataUpdatedAt: Date.now() - FRESH.candidate - 1 });
    render(
      <QueryClientProvider client={client}>
        <Reader queryKey={key} read={read} staleTime={FRESH.candidate} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('first')).toBeInTheDocument();
    await screen.findByText('second');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('outside the provider reads again on every mount, as before the cache', async () => {
    const key = queryKeys.candidate(queryPrefix('u1', 'admin'), 'c1');
    const read = vi.fn().mockResolvedValue('the record');
    const first = render(<Reader queryKey={key} read={read} staleTime={FRESH.candidate} />);
    await screen.findByText('the record');
    first.unmount();
    render(<Reader queryKey={key} read={read} staleTime={FRESH.candidate} />);
    expect(screen.getByText('loading')).toBeInTheDocument();
    await screen.findByText('the record');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });
});
