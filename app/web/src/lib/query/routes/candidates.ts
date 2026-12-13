/**
 * The Candidates sidebar link's prefetch (M045 S14, design 4c). The page is in the main chunk, so only
 * its first reads are warmed: the roles and the Ashby jobs (its filters), and, on the legacy list, the
 * whole list for every role (the link opens with no filter). On the server list nothing more is read:
 * `/page` and `/facets` may refresh rows while answering (route-registry.ts), so they wait for the visit.
 */
import { registerRoutePrefetch } from '../route-registry';
import { ashbyJobsQueryOptions, candidateListQueryOptions } from '../candidates';
import { rolesQueryOptions } from '../candidate-roles';
import { serverListOn } from '../../candidate-list-server';

registerRoutePrefetch('/candidates', {
  reads: ['GET /api/roles', 'GET /api/candidates/ashby-jobs', 'GET /api/candidates'],
  data: ({ client, prefix, me }) =>
    Promise.all([
      client.prefetchQuery(rolesQueryOptions(prefix)),
      client.prefetchQuery(ashbyJobsQueryOptions(prefix)),
      serverListOn(me) ? undefined : client.prefetchQuery(candidateListQueryOptions(prefix, null)),
    ]),
});
