/**
 * lib/query/candidate-roles.ts — the roles (agents) list as the Candidates page and a candidate's page read it
 * (`GET /api/roles`, unaudited, viewer and up; design 4b: fresh 5 minutes, no refetch on focus).
 *
 * The key is the shared `queryKeys.roles`: it holds the roles list exactly as `api.listRoles` answers it,
 * as every other page reading that key does, so they share one answer.
 */
import { queryOptions } from '@tanstack/react-query';
import { api } from '../../api';
import type { Role } from '../../types';
import { FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { useAppQuery, useQueryPrefix } from './scope';

/**
 * The roles read. GUARDED as the pages always were: an embedded host's API adapter may have no
 * `listRoles`; then the answer is an empty list, never a crash.
 */
export function rolesQueryOptions(prefix: QueryPrefix) {
  return queryOptions<Role[], Error>({
    queryKey: queryKeys.roles(prefix),
    queryFn: async () => (typeof api.listRoles === 'function' ? ((await api.listRoles()) ?? []) : []),
    staleTime: FRESH.roles,
  });
}

/** The roles list; `enabled` false makes no read (a shared viewer may not read it). */
export function useRolesQuery(enabled = true) {
  const prefix = useQueryPrefix();
  return useAppQuery<Role[]>({ ...rolesQueryOptions(prefix), enabled });
}
