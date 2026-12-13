/**
 * lib/query/page-reads.ts — what the Dashboard, Business impact and Phone calendar areas share on the
 * browser data cache (M045 S14): the reads behind two shared keys (the roles and the Ashby jobs list,
 * stored as the API sends them, so every page reading them shares one answer), and the small helpers
 * those pages read through. Its own file, so each page's change can be reverted on its own.
 *
 * Loaded by the sidebar's prefetch registry (routes/*.ts) with the main bundle: it imports nothing the
 * main bundle does not already carry.
 */
import { useCallback, useReducer } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import type { QueryKey, UseQueryOptions, UseQueryResult } from '@tanstack/react-query';
import { api } from '../../api';
import { NO_CACHE } from './client';
import { FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { useAppQueryClient, useQueryPrefix } from './scope';
import type { AppQueryClient } from './scope';

/**
 * The answer, or a failed read when there is none. An API answer is JSON, never `undefined`; the cache
 * refuses to hold `undefined` (and says so on the console), so a stub that answers nothing fails the
 * read the way a malformed answer does instead.
 */
export function answered<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('empty answer');
  return value;
}

/**
 * `useQuery` on a client the caller already holds. A page that resets its own reads must reset them on
 * the same client it reads them with: `useAppQuery` takes a client per call, which outside the provider
 * (a unit test, an embedded host) is a separate non-caching client for every read. Outside the provider
 * every freshness option is off, as `useAppQuery` does, so the page behaves as it did before the cache.
 */
export function useQueryOn<TData>(
  { client, caching }: AppQueryClient,
  options: UseQueryOptions<TData, Error, TData, QueryKey>,
): UseQueryResult<TData, Error> {
  return useQuery<TData, Error, TData, QueryKey>(caching ? options : { ...options, ...NO_CACHE }, client);
}

/**
 * Whose cache, which client, and `reset(key)`: forget that key's answer and read it again, the page's
 * Retry and Refresh (today's "set it to null and read again"). The repaint shows the reset at once, in
 * the same paint as the press, as the page's own state change used to: the cache tells its watchers on
 * the next tick.
 */
export function usePageReads() {
  const app = useAppQueryClient();
  const prefix = useQueryPrefix();
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  const reset = useCallback(
    (key: QueryKey) => {
      void app.client.resetQueries({ queryKey: key, exact: true });
      repaint();
    },
    [app],
  );
  /** Read a key again while its answer stays on screen (a re-read of the same thing). */
  const refetch = useCallback(
    (key: QueryKey) => {
      const done = app.client.refetchQueries({ queryKey: key, exact: true });
      repaint();
      return done;
    },
    [app],
  );
  return { app, prefix, reset, refetch };
}

/**
 * What a page shows for one read, in today's three states: the answer, the failure, or neither
 * (loading). A read running again after a failure is loading, as today's pages cleared the failure
 * before they read again; an answer being refreshed behind the page stays on screen.
 */
export function shownRead<T>(query: UseQueryResult<T, Error>): { data: T | null; error: Error | null } {
  if (query.status === 'success') return { data: query.data, error: null };
  if (query.status === 'error' && query.fetchStatus !== 'fetching') return { data: null, error: query.error };
  return { data: null, error: null };
}

/* ── Shared keys ─────────────────────────────────────────────────────── */

/** `GET /api/roles`: stored as the API sends it (the Roles key is shared by several pages). */
export function rolesQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.roles(prefix),
    queryFn: async () => answered(await api.listRoles()),
    staleTime: FRESH.roles,
  });
}

/** `GET /api/candidates/ashby-jobs`: stored as the API sends it (`{ jobs }`); the reader checks its shape. */
export function ashbyJobsQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.ashbyJobs(prefix),
    queryFn: async () => answered(await api.listCandidateAshbyJobs()),
    staleTime: FRESH.ashbyJobs,
  });
}
