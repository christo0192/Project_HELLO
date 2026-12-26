/**
 * lib/query/route-registry.ts — what a sidebar link warms before it is clicked (M045 S14, design 4c, 3m).
 *
 * A REGISTRY, path -> prefetch: each page area registers its own entry from its own file in
 * `./routes/` (route-prefetch.ts loads every module there, `import.meta.glob`), so adding a page's
 * prefetch never edits this file or the Layout. An entry may name:
 *   - `chunk`: the route's lazy chunk loader (the same `import()` the router uses: one module, one fetch);
 *   - `reads` + `data`: the reads it warms, each from `PREFETCHABLE_READS`, and the function that warms
 *     them in the cache (normally `client.prefetchQuery` with the page's own key and `staleTime`, so a
 *     fresh answer is not read again).
 *
 * A READ THAT WRITES IS NEVER PREFETCHED (design 3m, and the stricter brief: an audit row OR any row).
 * `PREFETCHABLE_READS` lists the only endpoints a prefetch may touch: each was checked in app/api/src to
 * write nothing when read (prefetch-guard.test.ts re-reads the handlers' source on every run). Registering
 * a read outside it throws. `NEVER_PREFETCH_READS` names the reads checked and refused: the audited ones
 * (phone calendar and slots, phone health, a candidate's phone cycles, the R1 review, Business impact) and
 * the server list's reads, which may refresh the read model's rows while answering (read repair,
 * lib/candidate-list-read.ts): `/api/candidates/page`, `/facets`, `/review-next`, `/api/dashboard/summary`;
 * and the screening funnel (`/api/funnel/summary`), whose handler first brings the roll-up up to date
 * (`ensureFresh()`, lib/funnel/refresh.ts), writing changed rows, when `FUNNEL_ROLLUP_MODE=diff`.
 * A page that reads one of those keeps today's read-on-visit and adds no refetch on focus.
 *
 * NOT PREFETCHED EITHER, though it writes nothing: the legacy whole list (`GET /api/candidates`,
 * `HEAVY_READS`), which pages through the whole candidates table; a hover must not cost that.
 *
 * The guard (`intent.ts`) decides WHEN: after 100 ms of hover or focus, at most four API reads in flight
 * (an entry holds as many places as the reads it names), none on a touch device or under saveData.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { MeResponse } from '../../types';
import { runBoundedPrefetch } from './intent';
import type { PrefetchEnvironment, PrefetchTask } from './intent';
import type { QueryPrefix } from './keys';

/** The only reads a prefetch may make (method, path as the API routes it). */
export const PREFETCHABLE_READS = [
  'GET /api/candidates/:id',
  'GET /api/candidates/summary',
  'GET /api/candidates/ashby-jobs',
  'GET /api/roles',
  'GET /api/notifications',
] as const;
export type PrefetchableRead = (typeof PREFETCHABLE_READS)[number];

/** Reads that write nothing but are too heavy to warm on a hover (the whole candidates table). */
export const HEAVY_READS = ['GET /api/candidates'] as const;

/** Reads the API audits when read (a row per read). */
export const AUDITED_READS = [
  'GET /api/phone/calendar',
  'GET /api/phone/calendar/slots',
  'GET /api/phone/health',
  'GET /api/phone/engagements/:id',
  'GET /api/candidates/:id/phone-cycles',
  'GET /api/interview-rounds/:id/review',
  'GET /api/impact',
  // Found by the page builders (M045 S15): each handler writes an audit row when read.
  'GET /api/interview-rounds/:id/integrity',
  'GET /api/integrations/ashby/mission-control/mappings',
  'GET /api/integrations/ashby/mission-control/workflows',
  'GET /api/integrations/ashby/mission-control/jobs',
  'GET /api/integrations/ashby/mission-control/stage-catalog',
  // 0206 (Calibration): one application's TA reasons, and the candidate page's TA feedback section.
  'GET /api/calibration/applications/:linkId',
  'GET /api/candidates/:id/ta-feedback',
] as const;

/**
 * Reads that may write rows while answering: the server list's read repair, and the funnel's refresh on
 * view (in `FUNNEL_ROLLUP_MODE=diff`, switched on in production, the handler runs a roll-up refresh pass
 * that writes the changed rows before it answers).
 */
export const WRITE_ON_READ_READS = [
  'GET /api/candidates/page',
  'GET /api/candidates/facets',
  'GET /api/candidates/review-next',
  'GET /api/dashboard/summary',
  'GET /api/funnel/summary',
  'GET /api/admin/funnel/summary',
] as const;

/** Never prefetched, never refetched on focus by the cache: neither list above may meet PREFETCHABLE_READS. */
export const NEVER_PREFETCH_READS = [...AUDITED_READS, ...WRITE_ON_READ_READS] as const;

/** What a prefetch is given: the tab's client, whose cache, and the sign-in answer (for the list mode). */
export interface PrefetchContext {
  client: QueryClient;
  prefix: QueryPrefix;
  me: MeResponse | null;
}

export interface RoutePrefetch {
  /** The route's lazy chunk (the router's own loader). */
  chunk?: () => Promise<unknown>;
  /** The reads `data` makes: each must be in PREFETCHABLE_READS. */
  reads?: readonly PrefetchableRead[];
  /** Warm the route's first read(s) in the cache. */
  data?: (context: PrefetchContext) => Promise<unknown> | void;
}

const registry = new Map<string, RoutePrefetch>();

/** Register a route's prefetch (a path as the sidebar links it, e.g. '/candidates'). */
export function registerRoutePrefetch(path: string, entry: RoutePrefetch): void {
  for (const read of entry.reads ?? []) {
    if (!(PREFETCHABLE_READS as readonly string[]).includes(read)) {
      throw new Error(`route prefetch for ${path} names a read that may not be prefetched: ${read}`);
    }
  }
  if (entry.data && !(entry.reads && entry.reads.length > 0)) {
    throw new Error(`route prefetch for ${path} warms data without naming its reads`);
  }
  registry.set(path, entry);
}

/** The entry for a path, if any. */
export function routePrefetchFor(path: string): RoutePrefetch | undefined {
  return registry.get(path);
}

/** Every registered path (tests). */
export function registeredPrefetchPaths(): string[] {
  return [...registry.keys()];
}

/** An entry's prefetch as a guard task: it holds one place in the bound per read it names. */
function taskFor(entry: RoutePrefetch, context: PrefetchContext): PrefetchTask {
  const run = () => Promise.all([entry.chunk?.(), context.me ? entry.data?.(context) : undefined]).catch(() => undefined);
  return Object.assign(run, { requests: entry.reads?.length ?? 0 });
}

/**
 * A path's prefetch as a task for the intent guard (`usePrefetchIntent` bounds and runs it), or undefined
 * when the path has no entry. Its `requests` is the number of reads the entry names.
 */
export function routePrefetchTask(path: string, context: PrefetchContext): PrefetchTask | undefined {
  const entry = registry.get(path);
  return entry ? taskFor(entry, context) : undefined;
}

/** Run a path's prefetch now (the intent guard has already waited); false when nothing ran. */
export function prefetchRoute(path: string, context: PrefetchContext, env?: PrefetchEnvironment): boolean {
  const entry = registry.get(path);
  if (!entry) return false;
  return runBoundedPrefetch(taskFor(entry, context), env);
}
