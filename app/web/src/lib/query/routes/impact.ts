/**
 * The Business impact page's sidebar prefetch (M045 S14, design 4c): its lazy chunk only. Its one read,
 * `GET /api/impact/summary`, writes an audit row when read (route-registry.ts `AUDITED_READS`), so it
 * is never warmed: the page reads it on the visit itself.
 */
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/impact', {
  chunk: () => import('../../../pages/BusinessImpactPage'),
});
