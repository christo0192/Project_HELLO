/**
 * The Candidates sidebar link's prefetch (M045 S14, design 4c). The page is in the main chunk, so only
 * its first reads are warmed: the roles and the Ashby jobs (its filters). Nothing else: the legacy whole
 * list (`GET /api/candidates`) pages through the whole candidates table (route-registry.ts
 * `HEAVY_READS`), and the server list's `/page` and `/facets` may refresh rows while answering
 * (`WRITE_ON_READ_READS`), so the list waits for the visit, as before.
 */
import { registerRoutePrefetch } from '../route-registry';
import { ashbyJobsQueryOptions } from '../candidates';
import { rolesQueryOptions } from '../candidate-roles';

registerRoutePrefetch('/candidates', {
  reads: ['GET /api/roles', 'GET /api/candidates/ashby-jobs'],
  data: ({ client, prefix }) =>
    Promise.all([client.prefetchQuery(rolesQueryOptions(prefix)), client.prefetchQuery(ashbyJobsQueryOptions(prefix))]),
});
