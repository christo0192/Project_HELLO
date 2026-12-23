/**
 * The Agents page's Lexy side (`/roles/lexy`, structured Lexy bots): its lazy chunk only.
 *
 * Its read, `GET /api/r1-bots`, is not on PREFETCHABLE_READS (its handler has not been checked to write
 * nothing when read), so it waits for the visit. There is no nav item: the Agents page's Christy / Lexy
 * control is the only way in, and the page itself is hidden unless GET /api/me says `lexy_bots: true`.
 */
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/roles/lexy', {
  chunk: () => import('../../../pages/LexyBotsPage'),
});
