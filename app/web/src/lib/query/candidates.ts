/**
 * lib/query/candidates.ts — the Candidates page through the data cache (M045 S14, design 4b-4d).
 *
 * Reads (every one checked in app/api/src):
 *   - `GET /api/candidates[?role_id]`   legacy whole list; unaudited, writes nothing: fresh 30 s. Never
 *                                        refetched on focus, never prefetched (it pages through the whole
 *                                        table). Keyed by role.
 *   - `GET /api/candidates/ashby-jobs`  unaudited: fresh 5 minutes, no refetch on focus.
 *   - `GET /api/roles`                  candidate-roles.ts (the shared `roles` key).
 *   - `/api/candidates/page` and `/facets` (server mode): they may refresh the read model's rows while
 *     answering (read repair), so they are never prefetched and never refetched on focus. The page's own
 *     hook (useServerCandidateList.ts) keeps its read logic and takes a held answer when it is fresh
 *     (30 s), through `fetchThroughCache`; a held answer shows at once on a revisit.
 *
 * Every key holds exactly what the `api.*` function answered (or, for the server reads, what the page's
 * typed fetcher answered); components pick what they show. The one exception: an answer of undefined (a
 * malformed adapter) is held as null, since the cache cannot hold undefined.
 *
 * Candidate rows prefetch the record (`GET /api/candidates/:id`, unaudited) and its page's chunk after
 * 300 ms of hover or focus (intent.ts `ROW_PREFETCH_DELAY_MS`); its sub-reads (phone cycles: audited)
 * load on the page.
 */
import { queryOptions } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { api } from '../../api';
import type { Candidate, CandidateAshbyJob } from '../../types';
import { candidateQueryOptions } from './candidate-detail';
import { areaKeys, FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { useAppQuery, useAppQueryClient, useQueryPrefix } from './scope';
import type { AppQueryClient } from './scope';

/** The legacy list for one role (`null`: every role), as the Candidates page and the Dashboard read it. */
export function candidateListQueryOptions(prefix: QueryPrefix, roleId: string | null) {
  return queryOptions<Candidate[] | null, Error>({
    queryKey: queryKeys.candidateList(prefix, roleId),
    queryFn: async () => (await api.listCandidates(roleId || undefined)) ?? null,
    staleTime: FRESH.candidateList,
  });
}

/** The legacy list; `enabled` false makes no read (server mode), a held answer is still returned. */
export function useCandidateListQuery(roleId: string | null, enabled: boolean, cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<Candidate[] | null>({ ...candidateListQueryOptions(prefix, roleId), enabled }, cache);
}

/** The Ashby jobs the Candidates filters list: exactly the API's answer (the page checks its shape). */
export function ashbyJobsQueryOptions(prefix: QueryPrefix) {
  return queryOptions<{ jobs: CandidateAshbyJob[] } | null, Error>({
    queryKey: queryKeys.ashbyJobs(prefix),
    // Inside the read so even a synchronous throw (an adapter without the call) is a failed read.
    queryFn: async () => (await api.listCandidateAshbyJobs()) ?? null,
    staleTime: FRESH.ashbyJobs,
  });
}

export function useAshbyJobsQuery() {
  const prefix = useQueryPrefix();
  return useAppQuery<{ jobs: CandidateAshbyJob[] } | null>(ashbyJobsQueryOptions(prefix));
}

/** The candidate page's chunk: the router's own loader (one module, one fetch). */
export const loadCandidateDetailChunk = () => import('../../pages/CandidateDetailPage');

/** Warm one candidate's record and page chunk (a row's prefetch). A fresh record is not read again. */
export function prefetchCandidateRecord(client: QueryClient, prefix: QueryPrefix, candidateId: string): Promise<unknown> {
  return Promise.all([loadCandidateDetailChunk(), client.prefetchQuery(candidateQueryOptions(prefix, candidateId))]);
}

/**
 * A row's prefetch for a candidate id, or undefined outside the cache's provider (nothing would be kept).
 * Run it through `usePrefetchIntent` (intent.ts), which applies the guard.
 */
export function useCandidateRowPrefetch(): ((candidateId: string) => () => Promise<unknown>) | undefined {
  const { client, caching } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const make = useCallback(
    (candidateId: string) => () => prefetchCandidateRecord(client, prefix, candidateId),
    [client, prefix],
  );
  return caching ? make : undefined;
}

/**
 * After a resume upload (a new candidate), design 4d: every list read and the Dashboard are marked stale.
 * The page reads its own list again as it always did; nothing else is read now.
 */
export function markCandidateAdded(client: QueryClient, prefix: QueryPrefix): void {
  void client.invalidateQueries({ queryKey: areaKeys.candidates(prefix), refetchType: 'none' });
  void client.invalidateQueries({ queryKey: areaKeys.dashboard(prefix), refetchType: 'none' });
}

/**
 * After a bucket's members change (added, removed, moved, a new bucket made with people, a bucket deleted):
 * a Candidates list filtered by a bucket (0227) shows other people now, so every list read is marked stale.
 * Nothing is read now; the list reads again when it is next shown.
 */
export function markCandidateListsStale(client: QueryClient, prefix: QueryPrefix): void {
  void client.invalidateQueries({ queryKey: areaKeys.candidates(prefix), refetchType: 'none' });
}
