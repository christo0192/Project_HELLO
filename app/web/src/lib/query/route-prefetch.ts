/**
 * lib/query/route-prefetch.ts — the registry with every area's entries loaded (what the Layout imports).
 *
 * Each page area registers its sidebar prefetch in its own file under `./routes/` by calling
 * `registerRoutePrefetch` from `./route-registry`; every module there is loaded here, so a new area adds
 * a file and edits nothing else. The registry lives in its own module so the entries can import it
 * without a cycle.
 */
export {
  AUDITED_READS,
  HEAVY_READS,
  NEVER_PREFETCH_READS,
  PREFETCHABLE_READS,
  WRITE_ON_READ_READS,
  prefetchRoute,
  registeredPrefetchPaths,
  registerRoutePrefetch,
  routePrefetchFor,
  routePrefetchTask,
} from './route-registry';
export type { PrefetchContext, PrefetchableRead, RoutePrefetch } from './route-registry';

// Test files beside them are never loaded into the app.
import.meta.glob(['./routes/*.ts', '!./routes/*.test.ts'], { eager: true });
