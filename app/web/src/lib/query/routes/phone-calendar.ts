/**
 * The Phone calendar's sidebar prefetch (M045 S14, design 4c): its lazy chunk, and the Agent picker's
 * names (`GET /api/roles`, writes nothing, route-registry.ts `PREFETCHABLE_READS`) under the shared
 * Roles key the page reads, for the roles that may read the calendar (a viewer's browser asks the
 * phone page nothing). The calendar itself, `GET /api/phone/calendar`, writes an audit row when read
 * (`AUDITED_READS`), so it is never warmed: the page reads it on the visit itself.
 */
import { hasFullAccess } from '../../roles';
import { loadPhoneCalendarPage } from '../../first-page';
import { registerRoutePrefetch } from '../route-registry';
import { rolesQuery } from '../page-reads';

registerRoutePrefetch('/phone-calendar', {
  chunk: loadPhoneCalendarPage,
  reads: ['GET /api/roles'],
  data: ({ client, prefix, me }) => {
    if (!me || !hasFullAccess(me.role) || me.principal === 'shared_viewer') return undefined;
    return client.prefetchQuery(rolesQuery(prefix));
  },
});
