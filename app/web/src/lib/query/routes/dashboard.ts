/**
 * The Dashboard's sidebar prefetch (M045 S14, design 4c): its lazy chunk, and the first reads of a
 * visit that write nothing when read (route-registry.ts `PREFETCHABLE_READS`), each warmed under the
 * page's own key and freshness so the page paints them at once and does not ask again.
 *
 * Never warmed: the server summary (`GET /api/dashboard/summary`, read repair) and the phone schedule
 * (`GET /api/phone/calendar`, audited); the page reads them on the visit itself. What is warmed follows
 * who is asking, as the page does: a viewer makes no work-queue or scoreboard read, and in server-list
 * mode the page reads no whole list and no legacy summary. The mode is read off the sign-in answer
 * (`serverCandidateList`) without the tab's fall-back flag, so a tab that has fallen back to the legacy
 * reads warms nothing for them: a missed warm, never a wrong one.
 */
import { registerRoutePrefetch } from '../route-registry';
import type { PrefetchableRead } from '../route-registry';
import {
  DEFAULT_FUNNEL_DAYS,
  candidateListQuery,
  dashboardIntentsQuery,
  funnelQuery,
  funnelWindow,
  legacySummaryQuery,
} from '../dashboard';
import { ashbyJobsQuery, rolesQuery } from '../page-reads';

const READS: readonly PrefetchableRead[] = [
  'GET /api/candidates',
  'GET /api/candidates/summary',
  'GET /api/notifications',
  'GET /api/funnel/summary',
  'GET /api/roles',
  'GET /api/candidates/ashby-jobs',
];

registerRoutePrefetch('/dashboard', {
  chunk: () => import('../../../pages/DashboardPage'),
  reads: READS,
  data: ({ client, prefix, me }) => {
    // A shared viewer never opens the Dashboard (their route guard sends them to their own page).
    if (!me || me.principal === 'shared_viewer') return undefined;
    const warm: Array<Promise<void>> = [];
    if (me.serverCandidateList !== true) {
      warm.push(client.prefetchQuery(candidateListQuery(prefix)), client.prefetchQuery(legacySummaryQuery(prefix)));
    }
    if (me.role !== 'viewer') {
      warm.push(
        client.prefetchQuery(dashboardIntentsQuery(prefix)),
        // The scoreboard's first read: the default window, no job or role filter.
        client.prefetchQuery(funnelQuery(prefix, funnelWindow(DEFAULT_FUNNEL_DAYS))),
        client.prefetchQuery(rolesQuery(prefix)),
        client.prefetchQuery(ashbyJobsQuery(prefix)),
      );
    }
    return Promise.all(warm);
  },
});
