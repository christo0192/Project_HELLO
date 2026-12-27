/**
 * lib/query/scope.ts — what every page hook needs: whose cache (the key prefix) and which client.
 *
 *   - `useQueryPrefix()`: `['u', userId, role]` for the signed-in person (keys.ts `queryPrefix`).
 *   - `useAppQueryClient()`: the tab's client from the provider, or, outside it (an embedded host, a unit
 *     test that renders a page on its own), a client of the component's own that caches nothing, so the
 *     page behaves exactly as it did before the cache: every mount reads again.
 *   - `useAppQuery(options)`: `useQuery` on that client; outside the provider every freshness option is
 *     turned off (NO_CACHE).
 *   - `fetchThroughCache` / `cachedAnswer`: the same for a hook that reads imperatively (the server
 *     Candidates list keeps its own read logic and takes the cache's answer when it is fresh).
 */
import { useContext, useMemo, useState } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import type { QueryClient, QueryKey, UseQueryOptions, UseQueryResult } from '@tanstack/react-query';
import { useAuthMe, useAuthUserId, useIsSharedViewer } from '../auth';
import { NO_CACHE, createUncachedQueryClient } from './client';
import { queryPrefix } from './keys';
import type { QueryPrefix } from './keys';

/** The key prefix for whoever is signed in. Stable across renders while they and their role stay. */
export function useQueryPrefix(): QueryPrefix {
  const userId = useAuthUserId();
  const role = useAuthMe()?.role ?? null;
  const shared = useIsSharedViewer();
  return useMemo(() => queryPrefix(userId, role, shared), [userId, role, shared]);
}

export interface AppQueryClient {
  client: QueryClient;
  /** False outside the provider: the client is the component's own and caches nothing. */
  caching: boolean;
}

/** The tab's client, or a non-caching client of this component's own outside the provider. */
export function useAppQueryClient(): AppQueryClient {
  const provided = useContext(QueryClientContext);
  const [own] = useState<QueryClient | null>(() => (provided ? null : createUncachedQueryClient()));
  return useMemo(
    () => (provided ? { client: provided, caching: true } : { client: own ?? createUncachedQueryClient(), caching: false }),
    [provided, own],
  );
}

/**
 * `useQuery` on the app's client; outside the provider, with every freshness option off.
 *
 * `cache`: the component's own `useAppQueryClient()` result, when the component also writes to the same
 * keys (setQueryData, invalidate, reset). Outside the provider each `useAppQueryClient()` call makes its
 * own non-caching client, so a component that reads and writes a key must use ONE: pass it here.
 * (Optional; added after the base commit. Inside the provider every call returns the same client.)
 */
export function useAppQuery<TData>(
  options: UseQueryOptions<TData, Error, TData, QueryKey>,
  cache?: AppQueryClient,
): UseQueryResult<TData, Error> {
  const own = useAppQueryClient();
  const { client, caching } = cache ?? own;
  return useQuery<TData, Error, TData, QueryKey>(caching ? options : { ...options, ...NO_CACHE }, client);
}

/** A cached answer for `key` and whether it is still fresh, or undefined when none is held. */
export function cachedAnswer<T>(
  { client, caching }: AppQueryClient,
  key: QueryKey,
  staleTime: number,
): { data: T; fresh: boolean } | undefined {
  if (!caching) return undefined;
  const state = client.getQueryState<T>(key);
  if (!state || state.data === undefined) return undefined;
  const fresh = !state.isInvalidated && staleTime > 0 && Date.now() - state.dataUpdatedAt < staleTime;
  return { data: state.data, fresh };
}

/**
 * Read `key` through the cache: the held answer when it is fresh (no request), else a new read (joined
 * with one already in flight for the same key). `fresh: true` always reads again (a Retry, a re-ask).
 * The read gets the cache's abort signal; `cancelRead` stops it.
 */
export function fetchThroughCache<T>(
  { client, caching }: AppQueryClient,
  key: QueryKey,
  read: (signal: AbortSignal) => Promise<T>,
  { staleTime, fresh = false }: { staleTime: number; fresh?: boolean },
): Promise<T> {
  return client.fetchQuery<T, Error, T, QueryKey>({
    queryKey: key,
    queryFn: ({ signal }) => read(signal),
    staleTime: caching && !fresh ? staleTime : 0,
    ...(caching ? {} : { gcTime: 0 }),
  });
}

/**
 * Mark one held answer as old: its next visit asks again, and nothing is read now. A read of it still on its
 * way may be from before the write that made it old, so what that read brings is marked old as well.
 */
export function markOld(client: QueryClient, key: QueryKey): void {
  const mark = () => void client.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
  mark();
  const read = client.getQueryCache().find({ queryKey: key, exact: true });
  if (read?.state.fetchStatus === 'fetching') void read.promise?.then(mark, mark);
}

/** Stop a read started by `fetchThroughCache` (its signal aborts; a held answer is kept). */
export function cancelRead({ client }: AppQueryClient, key: QueryKey): void {
  void client.cancelQueries({ queryKey: key, exact: true });
}
