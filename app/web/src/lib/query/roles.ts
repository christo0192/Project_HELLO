/**
 * lib/query/roles.ts — the Agents page's reads through the browser data cache (M045 S14, design 4b, 4d).
 *
 * TWO READS MOVE ONTO THE CACHE, both checked in app/api/src/routes/roles.ts to write no row when read:
 *   - `GET /api/roles` (`useRolesList`): the shared key `queryKeys.roles`, holding EXACTLY what
 *     `api.listRoles()` answers (the Dashboard, Candidates and other pages read the same key), fresh for
 *     `FRESH.roles` (5 minutes) for the pages that read it for a filter or a picker, no refetch on focus
 *     (design 4b). The Agents page itself paints the held list at once and reads it again on every visit
 *     (`useRolesList`), because its edit form is seeded from it.
 *   - `GET /api/roles/:id/question-parts` (`useRoleQuestionParts`): the read-only "the bot listens for"
 *     line under each saved question. Its read only fills the API's in-process parts cache (no row).
 *     Fresh for 0 ms: the parts are worked out in the background about a minute after a save, so every
 *     opening of the form reads them again exactly as today; the held answer only paints at once while
 *     that read runs. A save removes the role's held answer (`afterRoleSaved`), so a form never paints
 *     parts that describe the text as it was before the save.
 *
 * LEFT AS THEY ARE TODAY (not cached): the scorecard editor's own reads (the role's scorecard and the
 * metric library: the editor seeds its form from them and saves the whole scorecard as a new version),
 * Ask Hiku's draft job reads (a live job status), and the Scorebar drawer.
 *
 * Neither `api.listRoles` nor `api.getRoleQuestionParts` takes an abort signal, so none is passed (the
 * cache still drops a late answer for a page that has gone).
 *
 * THE FORMS: nothing here seeds a form. The agent form is seeded once, from the role the operator pressed
 * Edit on, and the scorecard editor from its own read; a refetch, a reset or an invalidation of these keys
 * changes the list under the form, never the form.
 */
import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Query, QueryClient, QueryKey, UseQueryResult } from '@tanstack/react-query';
import { api } from '../../api';
import type { Role, RoleQuestionPartsEntry } from '../../types';
import { NO_CACHE } from './client';
import { FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { useAppQueryClient, useQueryPrefix } from './scope';

/** `GET /api/roles/:id/question-parts`: one role's parts, under a `'role'` area of its own. */
export function roleQuestionPartsKey(prefix: QueryPrefix, roleId: string): QueryKey {
  return [...prefix, 'role', roleId, 'question-parts'];
}

/**
 * Every candidate record and its sub-reads (`areaKeys.candidate(p, id)` for any id). A role's save can
 * change a candidate record's `role_title` (lib/candidate-detail-reads.ts reads it from the role).
 */
export function candidateRecordsRoot(prefix: QueryPrefix): QueryKey {
  return [...prefix, 'candidate'];
}

/** The roles list read, as the page and the sidebar prefetch both make it (one key, one raw answer). */
export function rolesListOptions(prefix: QueryPrefix): { queryKey: QueryKey; queryFn: () => Promise<Role[]>; staleTime: number } {
  return {
    queryKey: queryKeys.roles(prefix),
    queryFn: () => api.listRoles(),
    staleTime: FRESH.roles,
  };
}

/**
 * How recent a held list must be to count as this visit's own read: the sidebar's hover read of `/roles`
 * (route-prefetch.ts) lands a moment before the click, and is the read this visit would make.
 */
export const ROLES_PAGE_JOIN_MS = 10_000;

/**
 * The Agents page reads the list again on EVERY visit (pull request 580 review S5): its edit form is
 * seeded from the list, and a list up to five minutes old could seed a form that then saves over a newer
 * change made by someone else. The held list is painted at once meanwhile. The only list not read again
 * is one read in the last `ROLES_PAGE_JOIN_MS` (the hover read for this very visit) that is neither
 * failed nor marked stale. This is this page's observer only: the shared key keeps `FRESH.roles`, so the
 * pages that read it for a filter or a picker keep their five minutes.
 */
function refetchOnEveryVisit(query: Query<Role[], Error, Role[], QueryKey>): boolean | 'always' {
  const { status, isInvalidated, dataUpdatedAt } = query.state;
  if (status === 'success' && !isInvalidated && Date.now() - dataUpdatedAt < ROLES_PAGE_JOIN_MS) return false;
  return 'always';
}

export interface RolesList {
  query: UseQueryResult<Role[], Error>;
  /**
   * The page's `load()`: forget the held list (the page shows "Loading agents…" again) and read it
   * again. After a write that landed and on Retry, exactly as before.
   */
  reload: () => Promise<void>;
  /**
   * The page's `readRoles()`: read the list again and keep what is on screen until the answer lands.
   * Resolves once the read has settled (it never rejects; a failure is the query's error).
   */
  reread: () => Promise<void>;
}

/**
 * `GET /api/roles` for the Agents page through the cache: the held list painted at once and read again on
 * every visit (`refetchOnEveryVisit`). Outside the provider: read on every mount, as before.
 */
export function useRolesList(): RolesList {
  const { client, caching } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const options = { ...rolesListOptions(prefix), refetchOnMount: refetchOnEveryVisit };
  const query = useQuery<Role[], Error, Role[], QueryKey>(caching ? options : { ...options, ...NO_CACHE }, client);
  // Both follow a write (or a Retry): every read under the roles key (one role's read, as Session detail
  // makes for the role title) is marked stale first with no request, then the list alone is read again.
  const reload = useCallback(() => {
    markStale(client, queryKeys.roles(prefix), false);
    return client.resetQueries({ queryKey: queryKeys.roles(prefix), exact: true });
  }, [client, prefix]);
  const reread = useCallback(() => {
    markStale(client, queryKeys.roles(prefix), false);
    return client.refetchQueries({ queryKey: queryKeys.roles(prefix), exact: true });
  }, [client, prefix]);
  return { query, reload, reread };
}

/** `GET /api/roles/:id/question-parts` through the cache; nothing is read for a new agent (`null`). */
export function useRoleQuestionParts(roleId: string | null): UseQueryResult<{ questions: RoleQuestionPartsEntry[] }, Error> {
  const { client, caching } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const options = {
    queryKey: roleQuestionPartsKey(prefix, roleId ?? ''),
    queryFn: () => api.getRoleQuestionParts(roleId ?? ''),
    enabled: roleId !== null,
    // Worked out in the background after a save: read again on every opening of the form, as today.
    staleTime: 0,
  };
  return useQuery<{ questions: RoleQuestionPartsEntry[] }, Error, { questions: RoleQuestionPartsEntry[] }, QueryKey>(
    caching ? options : { ...options, ...NO_CACHE },
    client,
  );
}

/** What a write on the Agents page marks stale or forgets, beyond the list the page reads again itself. */
export interface RolesCacheWrites {
  /**
   * The agent form's save landed. For an existing agent: its held question parts are forgotten, and every
   * held candidate record is marked stale (its `role_title` may have changed; no request now, the next
   * visit reads it). A new agent changes no candidate record. The list itself the page reloads.
   */
  afterRoleSaved: (roleId: string | null) => void;
  /**
   * A write that may have landed although it failed (a 5xx after the commit, a 404): the held list is
   * marked stale with no request now, so the next visit reads it instead of showing the held one.
   */
  rolesMayHaveChanged: () => void;
  /**
   * A scorecard save (or one that may have landed). It repoints the role's `active_scorecard_version_id`
   * (part of the raw roles answer, shown nowhere) and changes the role's `rubric_metrics` in the Ashby jobs
   * list (`GET /api/candidates/ashby-jobs`, the Candidates page's rubric filter). Both are marked stale with
   * no request now: nothing on this page shows either, and their pages read them on their next visit.
   */
  afterScorecardSaved: () => void;
}

function markStale(client: QueryClient, queryKey: QueryKey, exact = true): void {
  void client.invalidateQueries({ queryKey, exact, refetchType: 'none' });
}

export function useRolesCacheWrites(): RolesCacheWrites {
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();
  return useMemo(
    () => ({
      afterRoleSaved: (roleId: string | null) => {
        if (roleId === null) return;
        client.removeQueries({ queryKey: roleQuestionPartsKey(prefix, roleId), exact: true });
        markStale(client, candidateRecordsRoot(prefix), false);
      },
      // The list and every read under it (one role's read): any of them may now be out of date.
      rolesMayHaveChanged: () => markStale(client, queryKeys.roles(prefix), false),
      afterScorecardSaved: () => {
        markStale(client, queryKeys.roles(prefix));
        markStale(client, queryKeys.ashbyJobs(prefix));
      },
    }),
    [client, prefix],
  );
}
