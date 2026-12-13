/**
 * Sidebar prefetch for Ashby Mission Control (`/ashby-mission-control`, "Ashby Live Jobs"): the route's
 * chunk, and the shared roles list (`GET /api/roles`, on `PREFETCHABLE_READS`) under the same key and
 * freshness every page that names roles uses, so a fresh answer is not read again. The page's mapping,
 * workflow and live job reads are audited (an audit row per read) and are never prefetched.
 */
import { api } from '../../../api';
import { FRESH, queryKeys } from '../keys';
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/ashby-mission-control', {
  chunk: () => import('../../../pages/AshbyMissionControlPage'),
  reads: ['GET /api/roles'],
  // The page is admin-only (the API checks every call): no data is warmed for anyone else.
  data: ({ client, prefix, me }) =>
    me?.role === 'admin'
      ? client.prefetchQuery({ queryKey: queryKeys.roles(prefix), queryFn: () => api.listRoles(), staleTime: FRESH.roles })
      : undefined,
});
