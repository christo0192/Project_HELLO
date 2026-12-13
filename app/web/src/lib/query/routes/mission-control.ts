/**
 * Sidebar prefetch for Mission Control (`/mission-control`; `/admin` redirects there and is not a
 * sidebar link). The route's chunk only: none of the Overview's reads is on `PREFETCHABLE_READS`.
 * They write nothing when read (GET /api/status, /api/admin/sessions, /api/admin/allowlist,
 * /api/admin/quotas, /api/admin/audit, /api/integrations/ashby/mission-control/health), so they are
 * candidates for that list; the halt control's GET /api/phone/health is audited and never prefetched.
 */
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/mission-control', {
  chunk: () => import('../../../pages/MissionControlPage'),
});
