/**
 * lib/query/sessions.ts — the Session detail page (/sessions/:sessionId) on the browser data cache
 * (M045 S14, design 4b).
 *
 * What each read is (checked in app/api/src):
 *   - `GET /api/screening/:id` (session, transcript, scorecard): writes nothing (routes/screening.ts
 *     `readScreeningSession`). No row of design 4b names it; it is one candidate's record, so it takes the
 *     candidate's freshness, FRESH.candidate (15 s).
 *   - `GET /api/candidates/:id` (the name and the session's roll-up): writes nothing (on PREFETCHABLE_READS).
 *     Held under `queryKeys.candidate` EXACTLY as `api.getCandidate` returns it, so the Candidate page and
 *     this one share one answer. FRESH.candidate.
 *   - `GET /api/roles/:id` (the role's title): writes nothing (routes/roles.ts). Held under the roles root,
 *     so a role edit that marks the roles stale reaches it. FRESH.roles (5 min).
 * The page reads them through `readOnVisit` / `readAgain` (lib/query/r1.ts): no cache observer, so nothing
 * is read on focus or behind the page's back.
 */
import type { QueryKey } from '@tanstack/react-query';
import { queryKeys } from './keys';
import type { QueryPrefix } from './keys';

export const sessionKeys = {
  /** `GET /api/screening/:id`: a root of its own (no area of keys.ts holds a session). */
  session: (p: QueryPrefix, sessionId: string): QueryKey => [...p, 'session', sessionId],
  candidate: (p: QueryPrefix, candidateId: string): QueryKey => queryKeys.candidate(p, candidateId),
  role: (p: QueryPrefix, roleId: string): QueryKey => [...queryKeys.roles(p), 'one', roleId],
} as const;
