/**
 * The R1 settings page's prefetch (M045 S14, design 4c): its lazy chunk only. Its read,
 * `GET /api/admin/r1/settings`, writes nothing (routes/r1.ts) but is not on PREFETCHABLE_READS, so it
 * waits for the visit.
 */
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/admin/r1', {
  chunk: () => import('../../../pages/R1SettingsPage'),
});
