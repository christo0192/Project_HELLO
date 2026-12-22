/**
 * lib/query/keys.ts — the ONE key factory for the browser data cache (M045 S14, design 4b).
 *
 * Every key starts with the scope prefix `['u', userId, role]` (`queryPrefix`), so one signed-in person
 * can never read another's cached answer in the same tab, and the same person after a role change reads
 * nothing cached under the old role. A shared viewer's prefix carries `shared_viewer` in the role place:
 * their answers are never mixed with a staff viewer's.
 *
 * Every area of the app takes its keys from here, so a write on one page can mark another page's data
 * stale by prefix (design 4d): `areaKeys.candidates(p)` covers every Candidates list read (legacy list,
 * server page, facets, review next), `areaKeys.candidate(p, id)` the record and its sub-reads,
 * `areaKeys.dashboard(p)` every Dashboard read. Keys hold only ids and the page's own URL query
 * strings: never a token. Nothing here is persisted; the cache lives in memory only (client.ts).
 *
 * Freshness (`FRESH`, milliseconds) is design 4b's table. `AUDITED` reads (the API writes an audit row
 * when they are read) are 0: they are read again on every visit, so the audit trail keeps one row per
 * real view, and they are never prefetched or refetched on focus (route-prefetch.ts, PREFETCHABLE_READS).
 */
import type { QueryKey } from '@tanstack/react-query';

/** `['u', userId, role]`: the first three parts of every key. */
export type QueryPrefix = readonly ['u', string, string];

/** The role part of the prefix for a shared viewer (M039): never an app role. */
export const SHARED_VIEWER_SCOPE = 'shared_viewer';

/**
 * The prefix for a person. `userId` is the session's user id ('' when unknown, as outside the sign-in
 * check); `role` the app role from GET /api/me ('none' when unknown).
 */
export function queryPrefix(userId: string | null | undefined, role: string | null | undefined, shared = false): QueryPrefix {
  return ['u', userId ?? '', shared ? SHARED_VIEWER_SCOPE : (role ?? 'none')];
}

const MINUTE = 60_000;

/** `staleTime` per read (design 4b). */
export const FRESH = {
  /** Roles (agents) and the Ashby jobs list: shared by several pages, change rarely. */
  roles: 5 * MINUTE,
  ashbyJobs: 5 * MINUTE,
  /** The Candidates list (legacy whole list, server page, facets). */
  candidateList: 30_000,
  /** "Next not reviewed": a tiny answer, always asked again. */
  reviewNext: 0,
  /** One candidate and its unaudited sub-reads. */
  candidate: 15_000,
  /** Dashboard summary, its work queue, and the screening funnel. */
  dashboard: 60_000,
  funnel: 60_000,
  /** Business impact (manual refresh kept on the page). */
  impact: 5 * MINUTE,
  /** The R1 list and one R1 review. */
  r1List: 30_000,
  r1Review: 15_000,
  /** The phone halt switch (the shell line). */
  phoneHalt: 15_000,
  /** The LiveKit Cloud usage line and card (0232): the API memoises the same answer for 60 s. */
  livekitUsage: 60_000,
  /** Admin reads (allowlist, members, audit). */
  admin: 30_000,
  /** Any read that writes an audit row when read: read on every visit, never prefetched. */
  audited: 0,
  /**
   * Ask Hiku (M047, design 8.5): 0. A chat is read once on open and then kept current by the long-poll
   * writing events into the cache (setQueryData), never by refetching.
   */
  hiku: 0,
  /** Ask Hiku health (switch, sign-in and limit state): one read per minute at most. */
  hikuHealth: 60_000,
} as const;

/** How long an unused answer stays in memory (design 4b). */
export const GC_TIME_MS = 10 * MINUTE;

/**
 * True for a server Candidates list key (`candidatePage` or `candidateFacets`, any prefix) whose filter
 * query holds a typed search term (`q`: a name, an email, phone digits). Such an answer is not held once
 * the visit that asked it ends (useServerCandidateList.ts), as the R1 list holds a searched answer only
 * while it is watched; an unsearched answer stays for `GC_TIME_MS` and paints on a revisit.
 */
export function isSearchedCandidateListKey(key: QueryKey): boolean {
  if (key.length < 6 || key[0] !== 'u' || key[3] !== 'candidates') return false;
  if (key[4] !== 'page' && key[4] !== 'facets') return false;
  const filterQuery = key[5];
  return typeof filterQuery === 'string' && (new URLSearchParams(filterQuery).get('q') ?? '').trim() !== '';
}

const k = (prefix: QueryPrefix, ...parts: ReadonlyArray<string | number | boolean | null>): QueryKey => [...prefix, ...parts];

/**
 * Area roots: invalidate or reset one of these to reach every key under it (TanStack matches by
 * prefix unless `exact`).
 */
export const areaKeys = {
  /** Every Candidates list read: legacy list, server page, facets, review next. */
  candidates: (p: QueryPrefix) => k(p, 'candidates'),
  /** One candidate: the record and every sub-read under it. */
  candidate: (p: QueryPrefix, candidateId: string) => k(p, 'candidate', candidateId),
  /** Every Dashboard read (summary, work queue). */
  dashboard: (p: QueryPrefix) => k(p, 'dashboard'),
  /** Every screening funnel read. */
  funnel: (p: QueryPrefix) => k(p, 'funnel'),
  /** Every Business impact read. */
  impact: (p: QueryPrefix) => k(p, 'impact'),
  /** Every R1 read (list, review, review next). */
  r1: (p: QueryPrefix) => k(p, 'r1'),
  /** Every phone read (halt switch, calendar). */
  phone: (p: QueryPrefix) => k(p, 'phone'),
  /** Every admin read. */
  admin: (p: QueryPrefix) => k(p, 'admin'),
  /** Every Ask Hiku read (M047). */
  hiku: (p: QueryPrefix) => k(p, 'hiku'),
} as const;

/** The keys themselves. Parameters are the page's own canonical strings (URL query, ids). */
export const queryKeys = {
  roles: (p: QueryPrefix) => k(p, 'roles'),
  ashbyJobs: (p: QueryPrefix) => k(p, 'ashby-jobs'),

  /** Legacy whole list (`GET /api/candidates[?role_id]`): `null` is every role. */
  candidateList: (p: QueryPrefix, roleId: string | null) => k(p, 'candidates', 'list', roleId),
  /** Server list page: the filters' canonical query and the view (size, sort, dir, page). */
  candidatePage: (
    p: QueryPrefix,
    filterQuery: string,
    view: { size: number; sort: string | null; dir: string; page: number },
  ) => k(p, 'candidates', 'page', filterQuery, view.size, view.sort, view.dir, view.page),
  /** Server list counts for the filters' canonical query. */
  candidateFacets: (p: QueryPrefix, filterQuery: string) => k(p, 'candidates', 'facets', filterQuery),
  /**
   * "Next not reviewed" over a list query, after one candidate. Not read through the cache today: the
   * review-next walk keeps its own small memory (components/review/ServerNextNotReviewed.tsx).
   */
  candidateReviewNext: (p: QueryPrefix, listQuery: string, currentId: string) =>
    k(p, 'candidates', 'review-next', listQuery, currentId),

  /** `GET /api/candidates/:id`. */
  candidate: (p: QueryPrefix, candidateId: string) => k(p, 'candidate', candidateId),
  /** A sub-read of one candidate: 'notes', 'appeals', 'ashby-workflow', 'phone-cycles', 'phone-attempts', 'r1'. */
  candidateSub: (p: QueryPrefix, candidateId: string, sub: string) => k(p, 'candidate', candidateId, sub),

  /** Dashboard summary: `mode` is 'legacy' (`/api/candidates/summary`) or 'server' (`/api/dashboard/summary`). */
  dashboardSummary: (p: QueryPrefix, mode: 'legacy' | 'server') => k(p, 'dashboard', 'summary', mode),
  /** Dashboard work queue (`GET /api/notifications`). */
  dashboardIntents: (p: QueryPrefix) => k(p, 'dashboard', 'intents'),
  /** Screening funnel: the request's own query string (range, role or job, breakdown). */
  funnel: (p: QueryPrefix, query: string) => k(p, 'funnel', query),

  /** Business impact: range and filters as one canonical string. */
  impact: (p: QueryPrefix, query: string) => k(p, 'impact', query),

  /** R1 list: its params as one canonical string. */
  r1Rounds: (p: QueryPrefix, query: string) => k(p, 'r1', 'rounds', query),
  /** One R1 review (AUDITED read: FRESH.audited). */
  r1Review: (p: QueryPrefix, roundId: string) => k(p, 'r1', 'review', roundId),

  /** The phone halt switch (`/api/phone/halt-state`, or health on an older API). */
  phoneHalt: (p: QueryPrefix) => k(p, 'phone', 'halt'),
  /** The LiveKit Cloud usage (`/api/admin/livekit-usage`, admin only): the shell line. */
  livekitUsage: (p: QueryPrefix) => k(p, 'livekit', 'usage'),
  /** The phone calendar between two instants (AUDITED read: FRESH.audited). */
  phoneCalendar: (p: QueryPrefix, from: string, to: string) => k(p, 'phone', 'calendar', from, to),

  /** Ask Hiku (M047, design 8.5): the chat list, one chat with its messages, its progress, a report. */
  hikuConversations: (p: QueryPrefix) => k(p, 'hiku', 'conversations'),
  hikuConversation: (p: QueryPrefix, conversationId: string) => k(p, 'hiku', 'conversation', conversationId),
  hikuProgress: (p: QueryPrefix, conversationId: string) => k(p, 'hiku', 'progress', conversationId),
  hikuReport: (p: QueryPrefix, reportId: string) => k(p, 'hiku', 'report', reportId),
  hikuHealth: (p: QueryPrefix) => k(p, 'hiku', 'health'),

  /** An admin read, by name ('allowlist', 'members', 'audit', ...) and its own query string. */
  admin: (p: QueryPrefix, name: string, query = '') => k(p, 'admin', name, query),
} as const;
