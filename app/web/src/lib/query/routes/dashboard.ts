/**
 * The Dashboard's sidebar prefetch (M045 S14, design 4c): its lazy chunk, and the first reads of a
 * visit that write nothing when read (route-registry.ts `PREFETCHABLE_READS`), each warmed under the
 * page's own key and freshness so the page paints them at once and does not ask again.
 *
 * Never warmed: the server summary (`GET /api/dashboard/summary`, read repair), the screening funnel
 * (`GET /api/funnel/summary`, which may refresh the roll-up's rows first) and the phone schedule
 * (`GET /api/phone/calendar`, audited); the page reads them on the visit itself. What is warmed follows
 * who is asking, as the page does: a viewer makes no work-queue or scoreboard read, and in server-list
 * mode the page reads no legacy summary. The legacy whole list (`GET /api/candidates`) is never warmed:
 * it pages through the whole candidates table (route-registry.ts `HEAVY_READS`); the page reads it on
 * the visit, as before. The mode is read off the sign-in answer
 * (`serverCandidateList`) without the tab's fall-back flag, so a tab that has fallen back to the legacy
 * reads warms nothing for them: a missed warm, never a wrong one.
 */
import { hasFullAccess } from '../../roles';
import { loadDashboardPage } from '../../first-page';
import { registerRoutePrefetch } from '../route-registry';
import type { PrefetchableRead } from '../route-registry';
import { dashboardIntentsQuery, legacySummaryQuery } from '../dashboard';
import { ashbyJobsQuery, rolesQuery } from '../page-reads';

const READS: readonly PrefetchableRead[] = [
  'GET /api/candidates/summary',
  'GET /api/notifications',
  'GET /api/roles',
  'GET /api/candidates/ashby-jobs',
];

registerRoutePrefetch('/dashboard', {
  chunk: loadDashboardPage,
  reads: READS,
  data: ({ client, prefix, me }) => {
    // A shared viewer never opens the Dashboard (their route guard sends them to their own page).
    if (!me || me.principal === 'shared_viewer') return undefined;
    const warm: Array<Promise<void>> = [];
    if (me.serverCandidateList !== true) {
      warm.push(client.prefetchQuery(legacySummaryQuery(prefix)));
    }
    if (hasFullAccess(me.role)) {
      warm.push(
        client.prefetchQuery(dashboardIntentsQuery(prefix)),
        client.prefetchQuery(rolesQuery(prefix)),
        client.prefetchQuery(ashbyJobsQuery(prefix)),
      );
    }
    return Promise.all(warm);
  },
});
