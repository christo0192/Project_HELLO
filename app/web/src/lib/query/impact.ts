/**
 * lib/query/impact.ts — the Business impact page's read on the browser data cache (M045 S14).
 *
 * `GET /api/impact/summary` writes an audit row on every read (app/api/src/routes/impact.ts,
 * `recordAudit(req, 'resource.read', ...)`; route-registry.ts `AUDITED_READS`), so it is read once on
 * every visit (`FRESH.audited`): a revisit paints the held answer for the same weeks and job while that
 * one read runs, as the audit trail still gets one row per real view. Never prefetched, never read on
 * focus, never polled. The abort signal goes through.
 *
 * The list behind a count (`GET /api/impact/candidates`, audited too, fail-closed) stays as it is: read
 * when the list is opened, by `ImpactCandidateList`.
 */
import { queryOptions } from '@tanstack/react-query';
import { fetchImpactSummary } from '../impact';
import type { ImpactSummaryParams } from '../impact';
import { FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';

/** The weeks and the job as one canonical string: the key's part. */
export function impactQueryString(params: { from: string; to: string; job: string | null }): string {
  const query = new URLSearchParams({ from: params.from, to: params.to });
  if (params.job) query.set('job', params.job);
  return query.toString();
}

/** The summary for one window and job (interviewer and above). */
export function impactSummaryQuery(prefix: QueryPrefix, params: { from: string; to: string; job: string | null }) {
  const asked: ImpactSummaryParams = { from: params.from, to: params.to, job: params.job };
  return queryOptions({
    queryKey: queryKeys.impact(prefix, impactQueryString(params)),
    queryFn: ({ signal }) => fetchImpactSummary(asked, signal),
    staleTime: FRESH.audited,
  });
}
