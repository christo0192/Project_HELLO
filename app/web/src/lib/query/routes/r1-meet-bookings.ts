/**
 * The Meet bookings page's prefetch (M045 S14, design 4c): its lazy chunk only. Its read,
 * `GET /api/interview-rounds/meet-bookings`, writes nothing (routes/r1-meet-bookings.ts) but is not on
 * PREFETCHABLE_READS, so it waits for the visit.
 */
import { loadR1MeetBookingsPage } from '../../first-page';
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/interviews/meet-bookings', {
  chunk: loadR1MeetBookingsPage,
});
