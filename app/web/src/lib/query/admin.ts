/**
 * lib/query/admin.ts — the admin pages' reads through the browser data cache (M045 S14, builder E).
 *
 * Mission Control (`/mission-control`) and Ashby Mission Control (`/ashby-mission-control`) keep their own
 * read logic and state; they take the cache's answer through the two calls the base gives a page that
 * reads imperatively (scope.ts `cachedAnswer`, `fetchThroughCache`):
 *
 *   - on mount, a held answer is shown at once. A fresh one is all the visit needs (no request); a stale
 *     or invalidated one is shown while the visit's one read runs behind it;
 *   - every explicit read the page makes today (Refresh, Retry, a filter or page change, the re-read
 *     after its own write) still makes its request (`fresh: true`), with today's loading look;
 *   - nothing reads on focus, on reconnect or on a timer: the admin pages do none of that today.
 *
 * Every key is `queryKeys.admin(prefix, name, query)`, under the person's prefix (user id + role), so
 * an admin's answer is never read under anyone else's prefix, and a 403 removes the key (client.ts).
 * Each key holds exactly what the `api.*` function returned, untransformed, so two sections reading the
 * same endpoint (the Overview and the Access tab, say) share one answer.
 *
 * Freshness: `FRESH.admin` (30 s) for a read that records nothing; `FRESH.audited` (0: read on every
 * visit, the held answer only painted first) for the reads the API records an audit row for. Which is
 * which was checked in app/api/src (the report lists where).
 */
import { useMemo } from 'react';
import type { QueryKey } from '@tanstack/react-query';
import { areaKeys, FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { cachedAnswer, fetchThroughCache, useAppQueryClient, useQueryPrefix } from './scope';
import type { AppQueryClient } from './scope';

/** The admin reads, by the name their key carries. */
export const ADMIN_READS = {
  /** GET /api/status: the service and maintenance state (writes nothing). */
  status: 'status',
  /** GET /api/admin/sessions[?status]: query is `status=<s>` or '' (writes nothing). */
  sessions: 'sessions',
  /** GET /api/admin/allowlist (writes nothing). */
  allowlist: 'allowlist',
  /** GET /api/admin/quotas (writes nothing). */
  quotas: 'quotas',
  /** GET /api/admin/audit?limit&offset: query is `limit=<n>&offset=<n>` (writes nothing). */
  audit: 'audit',
  /** GET /api/integrations/ashby/mission-control/health (writes nothing). */
  ashbyHealth: 'ashby-health',
  /** GET /api/integrations/ashby/mission-control/intake (writes nothing). */
  ashbyIntake: 'ashby-intake',
  /** GET /api/admin/funnel/summary (no audit row; it may refresh the derived roll-up before it answers). */
  funnelSummary: 'funnel-summary',
  /** GET /api/admin/funnel/failures (writes nothing). */
  funnelFailures: 'funnel-failures',
  /** GET /api/admin/r1/settings (writes nothing). */
  r1Settings: 'r1-settings',
  /** GET /api/admin/r1/usage (writes nothing). */
  r1Usage: 'r1-usage',
  /** GET /api/admin/livekit-usage (writes nothing). */
  livekitUsage: 'livekit-usage',
  /** GET /api/integrations/ashby/mission-control/stage-catalog (AUDITED: recordAudit resource.list). */
  stageCatalog: 'stage-catalog',
  /** GET /api/integrations/ashby/mission-control/mappings (AUDITED: recordAudit resource.list). */
  ashbyMappings: 'ashby-mappings',
  /** GET /api/integrations/ashby/mission-control/workflows (AUDITED: recordAudit resource.list). */
  ashbyWorkflows: 'ashby-workflows',
  /** GET /api/integrations/ashby/mission-control/jobs (AUDITED: recordAudit resource.read; a live Ashby read). */
  ashbyLiveJobs: 'ashby-live-jobs',
} as const;
export type AdminReadName = (typeof ADMIN_READS)[keyof typeof ADMIN_READS];

/** The admin reads the API writes an audit row for when they are read. */
const AUDITED_ADMIN_READS: ReadonlySet<AdminReadName> = new Set<AdminReadName>([
  ADMIN_READS.stageCatalog,
  ADMIN_READS.ashbyMappings,
  ADMIN_READS.ashbyWorkflows,
  ADMIN_READS.ashbyLiveJobs,
]);

/**
 * The audit log read's key query for one page: the Overview's 50 newest and the Audit tab's first page
 * are the same request, so they share one answer.
 */
export function adminAuditQuery(limit: number, offset: number): string {
  return `limit=${limit}&offset=${offset}`;
}

/** `staleTime` for an admin read: 0 when the API audits it, else the admin window. */
export function adminStaleTime(name: AdminReadName): number {
  return AUDITED_ADMIN_READS.has(name) ? FRESH.audited : FRESH.admin;
}

/** Whose cache and which client: what every call below needs. */
export interface AdminCache {
  cache: AppQueryClient;
  prefix: QueryPrefix;
}

/** The tab's client and the signed-in person's prefix, stable while they and their role stay. */
export function useAdminCache(): AdminCache {
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();
  return useMemo(() => ({ cache, prefix }), [cache, prefix]);
}

/** The key of one admin read. */
export function adminKey({ prefix }: AdminCache, name: AdminReadName, query = ''): QueryKey {
  return queryKeys.admin(prefix, name, query);
}

/** Every key of one admin read, whatever its query (a prefix: TanStack matches keys under it). */
export function adminReadRoot({ prefix }: AdminCache, name: AdminReadName): QueryKey {
  return [...areaKeys.admin(prefix), name];
}

/**
 * The answer held for a read, and whether it is still fresh; undefined when none is held (or outside the
 * provider, where nothing is cached). An audited read's answer is never fresh: it is only painted first.
 */
export function heldAdminAnswer<T>(
  admin: AdminCache,
  name: AdminReadName,
  query = '',
): { data: T; fresh: boolean } | undefined {
  return cachedAnswer<T>(admin.cache, adminKey(admin, name, query), adminStaleTime(name));
}

/**
 * Read through the cache. `fresh: false` (a mount): the held answer when it is fresh, else one request.
 * `fresh: true` (Refresh, Retry, a filter or page change, a re-read after a write): always one request,
 * as today. A read already in flight for the same key is joined, not repeated. The `api.*` functions take
 * no abort signal, so a read is not cancelled when the page goes; its answer is kept for the next visit.
 */
export function readAdmin<T>(
  admin: AdminCache,
  name: AdminReadName,
  query: string,
  read: () => Promise<T>,
  { fresh }: { fresh: boolean },
): Promise<T> {
  return fetchThroughCache<T>(admin.cache, adminKey(admin, name, query), () => read(), {
    staleTime: adminStaleTime(name),
    fresh,
  });
}

/**
 * Hold a newer copy of a read's answer that the page made itself from the API's own answer to its write
 * (a stage's new label patched into the catalogue), in the read's own shape, so the next visit paints
 * what this one last showed. Outside the provider there is nothing to hold.
 */
export function storeAdminAnswer<T>(admin: AdminCache, name: AdminReadName, query: string, data: T): void {
  if (!admin.cache.caching) return;
  admin.cache.client.setQueryData<T>(adminKey(admin, name, query), data);
}

/**
 * Mark keys stale after a write (design 4d). Nothing on these pages watches a key, so nothing is read
 * here: the next visit (or the page's own re-read) reads again. Outside the provider there is nothing to
 * mark.
 */
export function invalidateKeys({ cache }: AdminCache, keys: readonly QueryKey[]): Promise<void> {
  if (!cache.caching) return Promise.resolve();
  return Promise.all(keys.map((queryKey) => cache.client.invalidateQueries({ queryKey }))).then(() => undefined);
}

/** Every key of the named admin reads. */
export function adminReadRoots(admin: AdminCache, ...names: AdminReadName[]): QueryKey[] {
  return names.map((name) => adminReadRoot(admin, name));
}

/**
 * Every candidate record held (`['candidate', id, ...]` for every id): for a write that changes candidates
 * this page cannot name (a session override, a records handover, an Ashby workflow action).
 */
export function everyCandidateRoot({ prefix }: AdminCache): QueryKey {
  return [...prefix, 'candidate'];
}
