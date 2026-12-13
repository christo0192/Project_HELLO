/**
 * Sidebar prefetch for the Agents page (`/roles`, M045 S14, design 4c).
 *
 * DATA ONLY, NO CHUNK: the router imports `RolesPage` statically (App.tsx), so it is already in the entry
 * bundle; a dynamic import of the same module would add no chunk and only a build warning.
 *
 * The one read warmed is `GET /api/roles` (on PREFETCHABLE_READS: it writes nothing when read), under the
 * shared `queryKeys.roles` key with the page's own options, so a fresh answer is not read again. The
 * question parts read is made only when a form opens, so it is not warmed.
 */
import { rolesListOptions } from '../roles';
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/roles', {
  reads: ['GET /api/roles'],
  data: ({ client, prefix }) => client.prefetchQuery(rolesListOptions(prefix)),
});
