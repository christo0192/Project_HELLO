/**
 * lib/query/client.ts — the browser data cache's client (M045 S14, design 4a, 4b, 4d, 4f).
 *
 * ONE `QueryClient` per tab, made in main.tsx and handed to `AuthProvider`, which provides it to the app
 * and drops it before sign-out and on a change of user (lib/auth.tsx).
 *
 *   - Memory only. Nothing is persisted: no localStorage, sessionStorage or IndexedDB, so personal data
 *     never outlives the tab or reaches the next person on a shared computer.
 *   - `gcTime` 10 minutes; `staleTime` per read (keys.ts `FRESH`), 0 unless a hook says otherwise.
 *   - No automatic retry (`retry: false`): a failed read fails as it does today, at once, with the page's
 *     own error state and Retry.
 *   - `networkMode: 'always'`: a read runs even when the browser says it is offline, so it fails as
 *     today ("Could not reach the server") instead of waiting silently.
 *   - No refetch on focus or on reconnect, for any read: before the cache a tab switch asked nothing
 *     (guarded by no-focus-refetch.test.ts).
 *   - A 401 is handled by the existing sign-out path (api-client.ts dispatches `auth:unauthorized`; the
 *     provider's sign-out cancels and clears the cache first). A 403 on a read removes that key (design
 *     4d), so a refused read never leaves stale data for the next visit. A key a mounted page still
 *     watches is removed as soon as nothing watches it: removing it at once would make that page ask
 *     again at once, and again on each refusal.
 */
import { clearPictureCache } from '../hiku/picture-cache';
import { QueryCache, QueryClient, notifyManager } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { ApiError } from '../api-client';
import { GC_TIME_MS } from './keys';

/**
 * An answer reaches the page in the same turn as the read's own promise (a microtask), as the pages'
 * hand-written reads did, not one timer later (TanStack's default `setTimeout(0)`): a page shows its
 * reads in the same frames it did before the cache, and readers that answered together draw together.
 * React batches the updates either way.
 */
notifyManager.setScheduler((callback) => queueMicrotask(callback));

/** True for the API's "you may not read this" (403). */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/** True for an answer that says this person must not see the data (401 or 403): never shown stale. */
export function isAccessRefusal(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/** The defaults every read starts from (a hook overrides `staleTime` and the refetch triggers). */
export const QUERY_DEFAULTS = {
  gcTime: GC_TIME_MS,
  staleTime: 0,
  retry: false,
  networkMode: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/** Options for a client that caches nothing: a page outside the provider behaves exactly as before. */
export const NO_CACHE = {
  staleTime: 0,
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/** The tab's client. */
export function createAppQueryClient(): QueryClient {
  // Refused reads a page still watches: removed once nothing watches them.
  const refusedWhileWatched = new WeakSet<object>();
  const removeKey = (query: Pick<Query, 'queryKey'>) => client.removeQueries({ queryKey: query.queryKey, exact: true });
  const cache = new QueryCache({
    onError: (error, query) => {
      if (!isForbidden(error)) return;
      if (query.getObserversCount() === 0) removeKey(query);
      else refusedWhileWatched.add(query);
    },
  });
  cache.subscribe((event) => {
    if (event.type !== 'observerRemoved' || !refusedWhileWatched.has(event.query)) return;
    if (event.query.getObserversCount() === 0 && isForbidden(event.query.state.error)) removeKey(event.query);
  });
  const client = new QueryClient({
    queryCache: cache,
    defaultOptions: { queries: { ...QUERY_DEFAULTS } },
  });
  return client;
}

/** A client that caches nothing (a page rendered outside the provider: an embedded host, a unit test). */
export function createUncachedQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { ...QUERY_DEFAULTS, ...NO_CACHE } } });
}

/**
 * Cancel every read in flight, then forget every answer: before sign-out and when the session's user
 * is not the one the cache was filled for (design 4f). Safe to call more than once.
 */
export function dropQueryCache(client: QueryClient): void {
  void client.cancelQueries();
  client.clear();
  // Ask Hiku pasted pictures held as data URLs for the tab: nothing of this person's outlives the sign-out.
  clearPictureCache();
}
