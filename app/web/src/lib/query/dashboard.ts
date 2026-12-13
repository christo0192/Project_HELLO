/**
 * lib/query/dashboard.ts — the Dashboard's reads on the browser data cache (M045 S14, design 4b, 4c).
 *
 * Each read here wraps the existing `api.*` function and stores EXACTLY what it returns (a key another
 * page also reads, such as the roles or the Ashby jobs list, must be able to share one answer); the
 * page shapes it. What each read may do, from app/api/src (route-registry.ts lists the audited and
 * write-on-read ones):
 *
 *   read                              writes on read   fresh for            refetch on focus
 *   GET /api/candidates               no               FRESH.candidateList  yes (design 4b)
 *   GET /api/candidates/summary       no               FRESH.dashboard      yes
 *   GET /api/dashboard/summary        yes (repair)     0                    no
 *   GET /api/notifications            no               FRESH.dashboard      yes
 *   GET /api/funnel/summary           no               FRESH.funnel         yes
 *   GET /api/roles                    no               FRESH.roles          no
 *   GET /api/candidates/ashby-jobs    no               FRESH.ashbyJobs      no
 *   GET /api/phone/calendar           yes (audit)      0                    no
 *
 * A read that writes is read once per visit (a revisit paints the held answer while that one read
 * runs) and never prefetched. Nothing here polls. The server summary's options live in the page
 * (DashboardPage.tsx): this module is loaded by the sidebar's prefetch registry (routes/dashboard.ts),
 * so it imports nothing the main bundle does not already carry.
 *
 * The roles and the Ashby jobs list (shared keys) and the helpers every page area uses are in
 * ./page-reads.ts.
 */
import { queryOptions } from '@tanstack/react-query';
import { api } from '../../api';
import { FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { answered } from './page-reads';

/* ── The Dashboard's reads ───────────────────────────────────────────── */

/** `GET /api/candidates` (every role): the legacy whole list, under the Candidates area's key. */
export function candidateListQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.candidateList(prefix, null),
    queryFn: async () => answered(await api.listCandidates()),
    staleTime: FRESH.candidateList,
    refetchOnWindowFocus: true,
  });
}

/** `GET /api/candidates/summary`: the legacy assessments aggregate. */
export function legacySummaryQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.dashboardSummary(prefix, 'legacy'),
    queryFn: async () => answered(await api.getCandidatesSummary()),
    staleTime: FRESH.dashboard,
    refetchOnWindowFocus: true,
  });
}

/** `GET /api/notifications` (interviewer and above): the work queue, as the API sends it. */
export function dashboardIntentsQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.dashboardIntents(prefix),
    queryFn: async () => answered(await api.listNotificationIntents()),
    staleTime: FRESH.dashboard,
    refetchOnWindowFocus: true,
  });
}

/** `GET /api/phone/calendar`: AUDITED, so read on every visit, never prefetched or refetched on focus. */
export function phoneCalendarQuery(prefix: QueryPrefix, window: { from: string; to: string }) {
  return queryOptions({
    queryKey: queryKeys.phoneCalendar(prefix, window.from, window.to),
    queryFn: ({ signal }) => api.getPhoneCalendar(window.from, window.to, signal),
    staleTime: FRESH.audited,
  });
}

/* ── The screening scoreboard (components/dashboard/ScreeningKpis.tsx) ── */

/** YYYY-MM-DD `days` before today (UTC), matching the server's own helper. */
function dayOffset(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

export interface FunnelParams {
  from: string;
  to: string;
  role_id?: string;
  job_id?: string;
}

/** The trailing window the scoreboard asks for: `rangeDays` days, today included. */
export function funnelWindow(rangeDays: number): { from: string; to: string } {
  return { from: dayOffset(rangeDays - 1), to: dayOffset(0) };
}

/** The scoreboard's first read on a visit: the default 30 days, no job or role filter. */
export const DEFAULT_FUNNEL_DAYS = 30;

/** The request's own query string (as `api.getScreeningFunnel` builds it): the funnel key's part. */
export function funnelQueryString(params: FunnelParams): string {
  const qs = new URLSearchParams();
  qs.set('from', params.from);
  qs.set('to', params.to);
  if (params.role_id) qs.set('role_id', params.role_id);
  if (params.job_id) qs.set('job_id', params.job_id);
  return qs.toString();
}

/** `GET /api/funnel/summary` (interviewer and above) for one window and filter. */
export function funnelQuery(prefix: QueryPrefix, params: FunnelParams) {
  return queryOptions({
    queryKey: queryKeys.funnel(prefix, funnelQueryString(params)),
    queryFn: async () => answered(await api.getScreeningFunnel(params)),
    staleTime: FRESH.funnel,
    refetchOnWindowFocus: true,
  });
}
