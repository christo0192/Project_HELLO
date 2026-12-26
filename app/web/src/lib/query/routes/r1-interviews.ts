/**
 * The R1 interviews sidebar link's prefetch (M045 S14, design 4c): the page's lazy chunk only. Its one
 * read, `GET /api/interview-rounds`, writes nothing (routes/r1.ts), but it is not on PREFETCHABLE_READS,
 * so it waits for the visit; the report names it as a candidate for that list.
 */
import { loadR1InterviewsPage } from '../../first-page';
import { registerRoutePrefetch } from '../route-registry';

registerRoutePrefetch('/interviews', {
  chunk: loadR1InterviewsPage,
});
