/**
 * Sidebar prefetch for the Agents page (`/roles`, M045 S14, design 4c).
 *
 * The page's file is warmed too (lib/first-page.ts has the loader).
 *
 * The one read warmed is `GET /api/roles` (on PREFETCHABLE_READS: it writes nothing when read), under the
 * shared `queryKeys.roles` key with the page's own options, so a fresh answer is not read again. The
 * question parts read is made only when a form opens, so it is not warmed.
 */
import { rolesListOptions } from '../roles';
import { loadRolesPage } from '../../first-page';
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/roles', {
  chunk: loadRolesPage,
  reads: ['GET /api/roles'],
  data: ({ client, prefix }) => client.prefetchQuery(rolesListOptions(prefix)),
});
