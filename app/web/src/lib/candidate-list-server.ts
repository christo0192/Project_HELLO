/**
 * lib/candidate-list-server.ts — the web's ONE door to the server-side Candidates list (M045 S11,
 * design 3d, 3f, 3g and 3l).
 *
 * The API answers six reads while it runs with CANDIDATE_LIST_MODE=server (app/api/src/routes/
 * candidate-list.ts, routes/dashboard.ts, the review-next route in routes/r1.ts):
 *
 *   GET or POST /api/candidates/page          one page of list rows (page number to row 2,000, then keyset)
 *   GET or POST /api/candidates/facets        every count the Candidates page shows
 *   GET or POST /api/candidates/review-next   "Next not reviewed" over a list's query
 *   POST        /api/candidates/pick          the booking panel's type-ahead (POST only; interviewer and up)
 *   GET         /api/dashboard/summary        the Dashboard's numbers
 *   GET         /api/interview-rounds/review-next   "Next not reviewed" over the R1 list's query
 *
 * A read that carries search text (`q`) is ALWAYS a POST with its keys in a JSON body (`read` below):
 * a name or an email typed in a search box never travels in an address, and the API refuses a GET
 * that carries one. The pick always carries text, so it is always a POST.
 *
 * Every typed fetcher, the mapping from the page's URL to a query string, the answers' checks and
 * the switch back to the legacy list live HERE, so a change of contract lands in one file.
 *
 * WHICH MODE. `/api/me` carries `serverCandidateList: true` only while the API runs the server list
 * (never for a shared viewer); absent means legacy, which is also what every older API means. That
 * field is the only thing the web keys on (`useServerCandidateListMode`), so the owner can switch back
 * without a web deploy: the next `/api/me` read (tab focus, token refresh, sign-in) says so.
 *
 * FALLBACK (design 3l). A server-mode read that finds the route absent — 404 (switch off, or an API
 * without the route), or the older API's "Path parameter validation failed" 400 (it reads `page` as a
 * candidate id) — switches THIS TAB to the legacy list for the rest of its life: an open tab is never
 * stranded by switching the API back or by a rolling deploy with mixed machines.
 *
 * PRIVACY. Search text goes to the API only in a POST body, never in a URL; nothing here logs a query,
 * an id or an answer, and nothing is stored outside memory (the anchors, the 422 store and the
 * fallback flag are let go when the signed-in user changes).
 */
import { useSyncExternalStore } from 'react';
import { apiClient, ApiError } from './api-client';
import { useAuthMe } from './auth';
import type { Candidate } from '../types';
import {
  applyCandidateListView,
  buildCandidateSearch,
  type CandidateFilters,
  type CandidateListView,
  type TaCounts,
  isTaPriority,
} from '../components/talent/candidateFilters';
import { isReviewId } from './review-queue';
import { formatRubricParam, type RubricSelection } from '../components/talent/rubricFilter';
import { resolveDateFilter } from '../components/talent/candidateDates';

/* ── Mode and fallback ────────────────────────────────────────────────── */

let fellBack = false;
const fallbackListeners = new Set<() => void>();

/** True once a server read found the route absent in this tab: the legacy list from then on. */
export function serverListFellBack(): boolean {
  return fellBack;
}

/** Switch this tab to the legacy list (a server route answered "not here"). */
export function fallBackToLegacyList(): void {
  if (fellBack) return;
  fellBack = true;
  for (const listener of [...fallbackListeners]) listener();
}

function subscribeFallback(listener: () => void): () => void {
  fallbackListeners.add(listener);
  return () => fallbackListeners.delete(listener);
}

/** Tests only: a fresh tab. */
export function resetServerListForTests(): void {
  fellBack = false;
  bucketFilterRefused = false;
  boundUser = undefined;
  boundMe = undefined;
  rubricCapability = 'unknown';
  missingInARow = 0;
  groupFlagRefused = false;
  groupCapability = 'unknown';
  groupMissingInARow = 0;
  anchorStore.clear();
  unsupportedQueries.clear();
  unsupportedVersion += 1;
  for (const listener of [...fallbackListeners]) listener();
  for (const listener of [...unsupportedListeners]) listener();
}

/** Whether `/api/me` says the server list is on (and this tab has not fallen back). */
export function serverListOn(me: { serverCandidateList?: unknown } | null | undefined): boolean {
  return me?.serverCandidateList === true && !fellBack;
}

/**
 * The mode for a page: true for the server-side list. Safe outside an AuthProvider (a component
 * rendered on its own in a test): there it is false, the legacy list.
 */
export function useServerCandidateListMode(): boolean {
  const me = useAuthMe();
  forgetOnUserChange(me?.userId ?? null);
  // A change of user (or a changed /api/me answer: the provider keeps the same object while the
  // content is the same) lets the flag refusal go; the capability itself follows every counts answer.
  if (me !== boundMe) {
    boundMe = me;
    groupFlagRefused = false;
    // The same for the bucket filter (0227): a 422 refusal does not outlive an API that now has it. (A full
    // page load starts from nothing anyway: this is module memory.)
    bucketFilterRefused = false;
    // A new /api/me answer (a deploy may have finished): the server is asked about groups again.
    // Set quietly (this runs during a render): the page reading it renders on with the new value.
    if (groupCapability === 'no') groupCapability = 'unknown';
    groupMissingInARow = 0;
  }
  const backed = useSyncExternalStore(subscribeFallback, serverListFellBack, serverListFellBack);
  return me?.serverCandidateList === true && !backed;
}

/** The user the tab's memory (fallback flag, 422 store, anchors) was built for. */
let boundUser: string | null | undefined;
/** The /api/me answer the rubric capability was decided under. */
let boundMe: unknown;

/**
 * A different signed-in user starts from nothing: the fallback flag, the queries the server refused
 * (which hold filter strings, search text included) and the keyset anchors. No listener is told: every
 * page reading the mode renders again anyway, because the user changed.
 */
function forgetOnUserChange(userId: string | null): void {
  if (userId === boundUser) return;
  if (boundUser !== undefined) {
    fellBack = false;
    bucketFilterRefused = false;
    anchorStore.clear();
    unsupportedQueries.clear();
    unsupportedVersion += 1;
    rubricCapability = 'unknown';
    missingInARow = 0;
    groupCapability = 'unknown';
    groupMissingInARow = 0;
  }
  boundUser = userId;
}

/* ── Errors ───────────────────────────────────────────────────────────── */

/** The read was cancelled by a newer one (or the page went away). Never shown. */
export class ServerListAborted extends Error {
  constructor() {
    super('aborted');
    this.name = 'ServerListAborted';
  }
}

/** The server list is not on this machine: the tab has switched to the legacy list. Never shown. */
export class ServerListOff extends Error {
  constructor() {
    super('server list off');
    this.name = 'ServerListOff';
  }
}

/** The answer did not have the contract's shape. */
export class ServerListMalformed extends Error {
  constructor(what: string) {
    super(`malformed ${what}`);
    this.name = 'ServerListMalformed';
  }
}

/**
 * 422 `unsupported_filter`: the server cannot apply a filter in this query (the rubric filter, until
 * the server reads it). The caller shows THIS query from the legacy list; the next query asks the
 * server again. Never shown.
 */
export class ServerListUnsupported extends Error {
  /** The keys the server named (empty when it named none). */
  readonly keys: readonly string[];
  constructor(keys: readonly string[] = []) {
    super('unsupported filter');
    this.name = 'ServerListUnsupported';
    this.keys = keys;
  }
}

export const isAborted = (error: unknown): boolean => error instanceof ServerListAborted;
/** Neither a cancellation, the switch back, nor a query the server cannot filter: something to show. */
export const isShownError = (error: unknown): boolean =>
  !(error instanceof ServerListAborted) && !(error instanceof ServerListOff) && !(error instanceof ServerListUnsupported);

/** An older API reads `/api/candidates/page` as `/api/candidates/:id` and refuses the id. */
const OLD_API_PATH_REFUSAL = 'Path parameter validation failed';

/**
 * One read. A request carrying search text (`q`) is a POST whose JSON body holds the same keys, so a
 * name typed in the search box never travels in an address (the API refuses a GET with `q`); every
 * other read is a GET with its keys in the query string.
 */
async function read<T>(path: string, params: URLSearchParams | null, signal: AbortSignal | undefined, forcePost = false): Promise<T> {
  if (signal?.aborted) throw new ServerListAborted();
  const post = forcePost || (params !== null && (params.get('q') ?? '') !== '');
  const qs = params && !post ? params.toString() : '';
  const url = qs ? `${path}?${qs}` : path;
  const init: RequestInit = post
    ? { method: 'POST', body: JSON.stringify(Object.fromEntries(params ?? [])), ...(signal ? { signal } : {}) }
    : signal ? { signal } : {};
  try {
    const answer = await apiClient.request<T>(url, init);
    if (signal?.aborted) throw new ServerListAborted();
    return answer;
  } catch (error) {
    if (signal?.aborted || error instanceof ServerListAborted) throw new ServerListAborted();
    if (error instanceof ApiError && (error.status === 404 || (error.status === 400 && error.message === OLD_API_PATH_REFUSAL))) {
      fallBackToLegacyList();
      throw new ServerListOff();
    }
    if (error instanceof ApiError && error.status === 422 && error.code === 'unsupported_filter') {
      throw new ServerListUnsupported(error.keys ?? []);
    }
    throw error;
  }
}

/* ── Queries the server cannot filter (422) ───────────────────────────── */

const UNSUPPORTED_MAX = 20;
const unsupportedQueries = new Set<string>();
const unsupportedListeners = new Set<() => void>();
let unsupportedVersion = 0;

/** Remember that the server cannot apply this filter query: the page shows it from the legacy list. */
export function markUnsupportedListQuery(filterQuery: string): void {
  if (unsupportedQueries.has(filterQuery)) return;
  unsupportedQueries.add(filterQuery);
  while (unsupportedQueries.size > UNSUPPORTED_MAX) unsupportedQueries.delete(unsupportedQueries.values().next().value as string);
  unsupportedVersion += 1;
  for (const listener of [...unsupportedListeners]) listener();
}

export function isUnsupportedListQuery(filterQuery: string): boolean {
  return unsupportedQueries.has(filterQuery);
}

/** Re-renders when a query is found unsupported; true when this one is. */
export function useUnsupportedListQuery(filterQuery: string): boolean {
  useSyncExternalStore(
    (listener) => {
      unsupportedListeners.add(listener);
      return () => unsupportedListeners.delete(listener);
    },
    () => unsupportedVersion,
    () => unsupportedVersion,
  );
  return unsupportedQueries.has(filterQuery);
}

/* ── The bucket filter (0227) ─────────────────────────────────────────── */

let bucketFilterRefused = false;
const bucketListeners = new Set<() => void>();

/**
 * The server answered 422 naming `bucket` (an API or database before 0227): for this tab, a bucket no
 * longer filters the list in place. Choosing one opens its page, and the page drops it from the address.
 */
export function markBucketFilterRefused(): void {
  if (bucketFilterRefused) return;
  bucketFilterRefused = true;
  for (const listener of [...bucketListeners]) listener();
}

/** True once the server has refused the bucket filter in this tab (for this user). */
export function useBucketFilterRefused(): boolean {
  return useSyncExternalStore(
    (listener) => {
      bucketListeners.add(listener);
      return () => bucketListeners.delete(listener);
    },
    () => bucketFilterRefused,
    () => bucketFilterRefused,
  );
}

/* ── The page's URL, as the server takes it ───────────────────────────── */

/**
 * The list's filter keys (the page's own URL keys) sent to the server. `rubric` is sent although the
 * server cannot apply it yet: it answers 422 `unsupported_filter`, and that query is the legacy list's.
 * Any key the server does not know is a 422, so nothing else is sent. `ta` (0198) likewise: a server with
 * the TA decision switched off (or one that predates it) answers 422, and that query is the legacy list's.
 * Kept by `sanitizeListQuery` too, so "Next not reviewed" and "back to list" keep a TA filter.
 */
export const LIST_FILTER_KEYS = [
  'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role', 'ashby', 'job', 'review', 'q', 'rubric', 'ta',
  // 2026-12-16: the candidate groups and the two date filters, as the server takes them (India days, inclusive).
  'group', 'added_from', 'added_to', 'scored_from', 'scored_to',
  // 0218: the lead lane. An API that predates it answers 422, and that query is the legacy list's.
  'lead',
  // 0227: one candidate bucket. An API or database that predates it answers 422 naming `bucket`: the page
  // then stops offering it (`markBucketFilterRefused`) and drops it from the address.
  'bucket',
  // 0244 (M058): the review priority (comma list of high, medium, low). A server with it switched off, a
  // database before 0244 or an older API answers 422 naming `priority`, and that query is the legacy list's.
  'priority',
] as const;
/** The list's view keys. */
export const LIST_VIEW_KEYS = ['page', 'size', 'sort', 'dir'] as const;
const LIST_KEYS: ReadonlySet<string> = new Set<string>([...LIST_FILTER_KEYS, ...LIST_VIEW_KEYS]);

/** Longest list query handed to a record page in router state (design 3d). */
export const LIST_QUERY_MAX = 2048;
/** Rows a page number reaches (design 3m); keyset continues from there. */
export const LIST_OFFSET_CAP = 2000;
/** A search counts its matches up to this many (`total_capped`, `search_capped`). */
export const SEARCH_COUNT_CAP = 50000;
/** The booking panel's type-ahead: fewest characters before it asks, rows it asks for. */
export const PICK_MIN_CHARS = 3;
export const PICK_LIMIT = 20;

/** The highest page number a page size can open (`page_limit`). */
export const pageLimitOf = (size: number): number => Math.floor(LIST_OFFSET_CAP / size);

/** The filters as the server reads them: the page's canonical URL, without the view. */
/** The API's bounds on `rubric` (S10b): at most 2,048 characters (a 400 beyond) and 50 choices (the rest dropped). */
export const SERVER_RUBRIC_MAX_CHARS = 2048;
export const SERVER_RUBRIC_MAX_CHOICES = 50;

/**
 * Whether the server can apply these ticks exactly as the page does. Beyond either bound it would
 * refuse the query or drop ticks the page keeps, so that query is the legacy list's (as on main).
 */
export function serverRubricFits(selection: RubricSelection): boolean {
  return selection.length <= SERVER_RUBRIC_MAX_CHOICES && formatRubricParam(selection).length <= SERVER_RUBRIC_MAX_CHARS;
}

/**
 * The page's filters as the server reads them. Its canonical URL, except for the two date
 * filters: the page writes `added=` / `scored=` (a preset such as `7d`, or a range), the
 * server takes `added_from` / `added_to` and `scored_from` / `scored_to`, IST days, worked out
 * here with the clock `now`. `ashby` is never sent (the page no longer reads it).
 */
export function serverFilterParams(filters: CandidateFilters, now: number = Date.now()): URLSearchParams {
  const params = buildCandidateSearch({ ...filters, jobState: null });
  for (const [key, filter] of [['added', filters.added], ['scored', filters.scored]] as const) {
    params.delete(key);
    if (!filter) continue;
    const { from, to } = resolveDateFilter(filter, now);
    params.set(`${key}_from`, from);
    params.set(`${key}_to`, to);
  }
  // `q` stays last, as in the page's own URL.
  const q = params.get('q');
  if (q !== null) {
    params.delete('q');
    params.set('q', q);
  }
  return params;
}

/** The filters (as the server reads them) and the view. */
export function serverListParams(filters: CandidateFilters, view: CandidateListView, now: number = Date.now()): URLSearchParams {
  return applyCandidateListView(serverFilterParams(filters, now), view);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A list's query as a record page may send it on: only the list's keys, each once (a repeated key is
 * a 400), a role only when it is a UUID (any other is a 400), at most `LIST_QUERY_MAX` characters.
 * Null when the input is not a query string or is too long. Router state is untrusted input.
 */
export function sanitizeListQuery(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > LIST_QUERY_MAX) return null;
  if (value !== '' && !value.startsWith('?')) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(value);
  } catch {
    return null;
  }
  const out = new URLSearchParams();
  for (const [key, raw] of params) {
    if (!LIST_KEYS.has(key) || out.has(key)) continue;
    if ((key === 'role' || key === 'bucket') && raw.trim() !== '' && !UUID.test(raw.trim())) continue;
    out.set(key, raw);
  }
  return out.toString();
}

/** The R1 list's query as its review-next reads it (`view`, `sort`, `page`, `dry_runs`), each once. */
export function sanitizeR1ListQuery(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > LIST_QUERY_MAX) return null;
  if (value !== '' && !value.startsWith('?')) return null;
  const params = new URLSearchParams(value);
  const out = new URLSearchParams();
  for (const key of ['view', 'sort', 'page', 'dry_runs']) {
    const raw = params.get(key);
    if (raw !== null && raw.length <= 32) out.set(key, raw);
  }
  return out.toString();
}

/** A list query as router state carries it to the record page (design 3d), or null when unusable. */
export function listQueryForState(listSearch: string): string | null {
  return listSearch.length <= LIST_QUERY_MAX ? listSearch : null;
}

/** The `listQuery` a record page was handed in router state, sanitized; null without one. */
export function listQueryFrom(state: unknown): string | null {
  const raw = (state as { listQuery?: unknown } | null)?.listQuery;
  return raw === undefined ? null : sanitizeListQuery(raw);
}

/** The R1 list's `listQuery` a review page was handed, sanitized; null without one. */
export function r1ListQueryFrom(state: unknown): string | null {
  const raw = (state as { listQuery?: unknown } | null)?.listQuery;
  return raw === undefined ? null : sanitizeR1ListQuery(raw);
}

/* ── Answers ──────────────────────────────────────────────────────────── */

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const counts = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (isRecord(v)) for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n) && n > 0) out[k] = n;
  return out;
};

export interface CandidatePageAnswer {
  rows: Candidate[];
  /** The page number answered; null for a keyset page. */
  page: number | null;
  size: number;
  /** Null only for a page number past row 2,000, answered without counting (keep the last known). */
  total: number | null;
  /** A search matched more than 50,000 rows: `total` is that bound. */
  total_capped: boolean;
  has_more: boolean;
  /** The page number reaches past row 2,000: no rows. */
  capped: boolean;
  page_limit: number;
  anchor_missing: boolean;
  facts_as_of: string | null;
  pending_refresh: number;
}

export interface CandidateFacetsAnswer {
  total: number;
  status: Record<string, number>;
  recommendation: Record<string, number>;
  resume_review: Record<string, number>;
  intake_type: Record<string, number>;
  assessed_total: number;
  assessed: number;
  job_state: { all: number; active: number; paused: number };
  review: { all: number; not_reviewed: number; reviewed: number };
  visible: number;
  arriving: { count: number; oldest_created_at: string | null };
  phone_progress_unknown: boolean;
  phone_searchable: boolean;
  search_capped: boolean;
  facts_as_of: string | null;
  pending_refresh: number;
  /**
   * The Rubric group (0194): null with no job applied or a job whose agent has no rubric; ABSENT
   * (undefined) from an API that does not count ratings yet, which means "rubric views are the legacy
   * list's" (see `rubricCapability`).
   */
  rubric?: ServerRubricGroup | ServerRubricSkipped | null;
  /**
   * The TA group (0198): per recommendation the candidates TA accepted, rejected, pending and untracked,
   * over the scope and the recommendation filter. ABSENT when the server has the TA decision switched
   * off or predates it: the TA filter is then not shown.
   */
  ta_decision?: Record<'advance' | 'hold' | 'reject', TaCounts>;
  /**
   * The candidate groups (2026-12-16): per group (only groups with anyone), per Disconnected
   * sub-status, and their total. Counted over the view with every other filter applied except
   * the group and status filters, so the eight add up to `group_total`. ABSENT from an API that
   * predates them: the page then shows the legacy list, which works the groups out itself.
   */
  group?: Record<string, number>;
  group_sub?: Record<string, number>;
  group_total?: number;
  /**
   * The lead lanes (0218): `all` the view with every filter but the lane, then warm and cold. ABSENT from
   * an API or a database that predates them: the Lead type control is then not shown.
   */
  lead?: { all: number; warm: number; cold: number };
}

/** The group not counted this time (`rubric_group=0`): the caller keeps the last full one for the job. */
export interface ServerRubricSkipped {
  role_id: string;
  skipped: true;
}

/** A full group (counted), as opposed to null, absent or skipped. */
export function isFullRubricGroup(value: unknown): value is ServerRubricGroup {
  return isRecord(value) && typeof value.role_id === 'string' && value.skipped !== true && Array.isArray(value.metrics);
}

/** The facets' Rubric group as the server counts it (over owner, role, job and job state only). */
export interface ServerRubricGroup {
  role_id: string;
  /** "Of N with a rubric on this job." */
  rated_total: number;
  /** "M rated on an earlier version of this rubric are not counted." */
  earlier_version: number;
  /** Every metric of the agent, in the jobs answer's order: counts per level (Poor .. Excellent). */
  metrics: Array<{ key: string; counts: [number, number, number, number] }>;
}

export interface CandidateReviewNextAnswer {
  next_id: string | null;
  others_not_reviewed: number;
  /** The candidate on screen is itself one of the list's not-reviewed ones. */
  current_open: boolean;
  search_capped: boolean;
  pending_refresh: number;
}

export interface CandidatePickRow {
  id: string;
  name: string | null;
  role_id: string | null;
  status_key: string | null;
  /** What the legacy panel's status line reads (candidateDisplayStatus); absent from an older API. */
  status?: string | null;
  phone_state?: string | null;
  phone_state_reason?: string | null;
  dial_count?: number | null;
}

export interface DashboardSummaryAnswer {
  total: number;
  arriving: number;
  status: Record<string, number>;
  recommendation_distribution: { advance: number; hold: number; reject: number };
  assessed_count: number;
  average_score: number | null;
  /** Candidates added per UTC day, the 14 days ending today, oldest first, every day present. */
  added_per_day: Array<{ day: string; count: number }>;
  phone_progress_unknown: boolean;
  recent: Candidate[];
  facts_as_of: string | null;
  pending_refresh: number;
}

export interface R1ReviewNextAnswer {
  /** False when the queue answered no counts (marks unavailable): no walk, no link. */
  available: boolean;
  next_id: string | null;
  others_not_reviewed: number;
  at_least: boolean;
  beyond: boolean;
  /** The round on screen is itself one of the walk's not-reviewed ones. */
  current_open: boolean;
}

const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * One list row as the table reads it: the legacy row's fields, with every field the table prints as
 * text checked at this boundary (a value of another type becomes null, never a crash), skills a list
 * of strings. A row without a string id or status is dropped: it could not be linked or labelled.
 */
function rowOf(raw: Json): Candidate {
  return {
    ...(raw as unknown as Candidate),
    name: textOrNull(raw.name),
    email: textOrNull(raw.email),
    phone_e164: textOrNull(raw.phone_e164),
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    skills: Array.isArray(raw.skills) ? raw.skills.filter((skill): skill is string => typeof skill === 'string') : [],
    // 0244: on every row or on none; any value but a band is no band.
    ...('ta_priority' in raw ? { ta_priority: isTaPriority(raw.ta_priority) ? raw.ta_priority : null } : {}),
  };
}

function rowsOf(value: unknown, what: string): Candidate[] {
  if (!Array.isArray(value)) throw new ServerListMalformed(what);
  return value
    .filter((row): row is Json => isRecord(row) && typeof row.id === 'string' && typeof row.status === 'string')
    .map(rowOf);
}

export function readPageAnswer(raw: unknown): CandidatePageAnswer {
  if (!isRecord(raw)) throw new ServerListMalformed('page');
  const size = num(raw.size);
  return {
    rows: rowsOf(raw.rows, 'page rows'),
    page: typeof raw.page === 'number' ? raw.page : null,
    size,
    total: typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : null,
    total_capped: raw.total_capped === true,
    has_more: raw.has_more === true,
    capped: raw.capped === true,
    page_limit: typeof raw.page_limit === 'number' ? raw.page_limit : pageLimitOf(size || 10),
    anchor_missing: raw.anchor_missing === true,
    facts_as_of: str(raw.facts_as_of),
    pending_refresh: num(raw.pending_refresh),
  };
}

function taGroupOf(value: unknown): Record<'advance' | 'hold' | 'reject', TaCounts> {
  const g = isRecord(value) ? value : {};
  const one = (v: unknown): TaCounts => {
    const c = isRecord(v) ? v : {};
    return { accepted: num(c.accepted), rejected: num(c.rejected), pending: num(c.pending), untracked: num(c.untracked) };
  };
  return { advance: one(g.advance), hold: one(g.hold), reject: one(g.reject) };
}

function rubricGroupOf(value: unknown): ServerRubricGroup | ServerRubricSkipped | null {
  if (!isRecord(value) || typeof value.role_id !== 'string') return null;
  if (value.skipped === true) return { role_id: value.role_id, skipped: true };
  return {
    role_id: value.role_id,
    rated_total: num(value.rated_total),
    earlier_version: num(value.earlier_version),
    metrics: (Array.isArray(value.metrics) ? value.metrics : [])
      .filter((m): m is Json => isRecord(m) && typeof m.key === 'string')
      .map((m) => {
        const c = Array.isArray(m.counts) ? m.counts : [];
        return { key: m.key as string, counts: [num(c[0]), num(c[1]), num(c[2]), num(c[3])] as [number, number, number, number] };
      }),
  };
}

/* ── Can the server answer rubric views? ──────────────────────────────── */

/**
 * Decided once per session from the first counts answer (does it carry the `rubric` field?), and
 * decided again after each new `/api/me` answer (a deploy may have finished). 'no' means an API that
 * does not count ratings yet: rubric views are then shown from the legacy list, as before.
 */
let rubricCapability: 'unknown' | 'yes' | 'no' = 'unknown';
const rubricListeners = new Set<() => void>();

/** Counts answers in a row without the field, on a session that had seen it. */
let missingInARow = 0;

/**
 * Every counts answer says whether the server counts ratings. The first decides; any later answer
 * WITH the field upgrades 'no' to 'yes' (a rolling deploy reached this tab's machine); answers without
 * it downgrade 'yes' only after two in a row (one older machine during a deploy is not enough).
 */
function noteRubricField(present: boolean): void {
  if (present) {
    missingInARow = 0;
    setRubricCapability('yes');
    return;
  }
  if (rubricCapability === 'unknown') {
    setRubricCapability('no');
    return;
  }
  missingInARow += 1;
  if (missingInARow >= 2) setRubricCapability('no');
}

function setRubricCapability(next: 'unknown' | 'yes' | 'no'): void {
  if (rubricCapability === next) return;
  rubricCapability = next;
  for (const listener of [...rubricListeners]) listener();
}

export function serverRubricCapability(): 'unknown' | 'yes' | 'no' {
  return rubricCapability;
}

/** The capability as a page reads it (re-renders when the first counts answer decides it). */
export function useServerRubricCapability(): 'unknown' | 'yes' | 'no' {
  return useSyncExternalStore(
    (listener) => {
      rubricListeners.add(listener);
      return () => rubricListeners.delete(listener);
    },
    serverRubricCapability,
    serverRubricCapability,
  );
}

export function readFacetsAnswer(raw: unknown): CandidateFacetsAnswer {
  if (!isRecord(raw)) throw new ServerListMalformed('facets');
  const jobs = isRecord(raw.job_state) ? raw.job_state : {};
  const review = isRecord(raw.review) ? raw.review : {};
  const arriving = isRecord(raw.arriving) ? raw.arriving : {};
  return {
    total: num(raw.total),
    status: counts(raw.status),
    recommendation: counts(raw.recommendation),
    resume_review: counts(raw.resume_review),
    intake_type: counts(raw.intake_type),
    assessed_total: num(raw.assessed_total),
    assessed: num(raw.assessed),
    job_state: { all: num(jobs.all), active: num(jobs.active), paused: num(jobs.paused) },
    review: { all: num(review.all), not_reviewed: num(review.not_reviewed), reviewed: num(review.reviewed) },
    visible: num(raw.visible),
    arriving: { count: num(arriving.count), oldest_created_at: str(arriving.oldest_created_at) },
    phone_progress_unknown: raw.phone_progress_unknown === true,
    phone_searchable: raw.phone_searchable === true,
    search_capped: raw.search_capped === true,
    facts_as_of: str(raw.facts_as_of),
    pending_refresh: num(raw.pending_refresh),
    ...('rubric' in raw ? { rubric: rubricGroupOf(raw.rubric) } : {}),
    ...(isRecord(raw.ta_decision) ? { ta_decision: taGroupOf(raw.ta_decision) } : {}),
    ...(isRecord(raw.group)
      ? {
          group: counts(raw.group),
          group_sub: counts(raw.group_sub),
          ...(typeof raw.group_total === 'number' && Number.isFinite(raw.group_total) ? { group_total: raw.group_total } : {}),
        }
      : {}),
    ...(isRecord(raw.lead) ? { lead: { all: num(raw.lead.all), warm: num(raw.lead.warm), cold: num(raw.lead.cold) } } : {}),
  };
}

export function readReviewNextAnswer(raw: unknown): CandidateReviewNextAnswer {
  if (!isRecord(raw)) throw new ServerListMalformed('review-next');
  const next = str(raw.next_id);
  return {
    next_id: next !== null && isReviewId(next) ? next : null,
    others_not_reviewed: num(raw.others_not_reviewed),
    current_open: raw.current_open === true,
    search_capped: raw.search_capped === true,
    pending_refresh: num(raw.pending_refresh),
  };
}

export function readR1ReviewNextAnswer(raw: unknown): R1ReviewNextAnswer {
  if (!isRecord(raw)) throw new ServerListMalformed('r1 review-next');
  const next = str(raw.next_id);
  return {
    available: raw.available === true,
    next_id: next !== null && isReviewId(next) ? next : null,
    others_not_reviewed: num(raw.others_not_reviewed),
    at_least: raw.at_least === true,
    beyond: raw.beyond === true,
    current_open: raw.current_open === true,
  };
}

export function readPickAnswer(raw: unknown): CandidatePickRow[] {
  if (!isRecord(raw) || !Array.isArray(raw.candidates)) throw new ServerListMalformed('pick');
  return raw.candidates
    .filter((row): row is Json => isRecord(row) && typeof row.id === 'string')
    .map((row) => ({
      id: row.id as string,
      name: str(row.name),
      role_id: str(row.role_id),
      status_key: str(row.status_key),
      ...('status' in row ? { status: str(row.status) } : {}),
      ...('phone_state' in row ? { phone_state: str(row.phone_state) } : {}),
      ...('phone_state_reason' in row ? { phone_state_reason: str(row.phone_state_reason) } : {}),
      ...('dial_count' in row
        ? { dial_count: typeof row.dial_count === 'number' && Number.isInteger(row.dial_count) && row.dial_count >= 0 ? row.dial_count : null }
        : {}),
    }));
}

export function readDashboardSummary(raw: unknown): DashboardSummaryAnswer {
  if (!isRecord(raw)) throw new ServerListMalformed('dashboard summary');
  const dist = isRecord(raw.recommendation_distribution) ? raw.recommendation_distribution : {};
  return {
    total: num(raw.total),
    arriving: num(raw.arriving),
    status: counts(raw.status),
    recommendation_distribution: { advance: num(dist.advance), hold: num(dist.hold), reject: num(dist.reject) },
    assessed_count: num(raw.assessed_count),
    average_score: typeof raw.average_score === 'number' && Number.isFinite(raw.average_score) ? raw.average_score : null,
    added_per_day: (Array.isArray(raw.added_per_day) ? raw.added_per_day : [])
      .filter((d): d is Json => isRecord(d) && typeof d.day === 'string')
      .map((d) => ({ day: d.day as string, count: num(d.count) })),
    phone_progress_unknown: raw.phone_progress_unknown === true,
    recent: rowsOf(raw.recent ?? [], 'recent rows'),
    facts_as_of: str(raw.facts_as_of),
    pending_refresh: num(raw.pending_refresh),
  };
}

/* ── Fetchers ─────────────────────────────────────────────────────────── */

/** One page of list rows. `after` continues past row 2,000 from that candidate (keyset). */
export async function fetchCandidatePage(
  params: URLSearchParams,
  anchor: { after?: string | null } = {},
  signal?: AbortSignal,
): Promise<CandidatePageAnswer> {
  const query = new URLSearchParams(params);
  if (anchor.after) {
    // A keyset page is read from the anchor, not by its number.
    query.delete('page');
    query.set('after', anchor.after);
  }
  return readPageAnswer(await read<unknown>('/api/candidates/page', query, signal));
}

/** Every count the Candidates page shows, for these filters. */
/**
 * An API that does not know `rubric_group` yet refuses it as an unknown key (422). Then it is not sent
 * again this session (reset with the rest after a new /api/me answer), and the read is asked again
 * without it: that API counts the group every time, which is correct, only slower.
 */
let groupFlagRefused = false;

/**
 * Every count the Candidates page shows, for these filters. `skipGroup`: the caller already holds this
 * job's Rubric group (its counts depend only on the scope, role, job and job state), so the server is
 * told not to count it again (`rubric_group=0`; the answer then says `skipped`).
 */
export async function fetchCandidateFacets(
  params: URLSearchParams,
  signal?: AbortSignal,
  { skipGroup = false }: { skipGroup?: boolean } = {},
): Promise<CandidateFacetsAnswer> {
  const query = new URLSearchParams(params);
  for (const key of LIST_VIEW_KEYS) query.delete(key);
  const flagged = skipGroup && !groupFlagRefused;
  if (flagged) query.set('rubric_group', '0');
  let raw: unknown;
  try {
    raw = await read<unknown>('/api/candidates/facets', query, signal);
  } catch (error) {
    // Only a refusal that names the flag turns it off (this session) and asks again without it; any
    // other 422 is the caller's, as before, and the flag stays on.
    if (!(flagged && error instanceof ServerListUnsupported && error.keys.includes('rubric_group'))) throw error;
    groupFlagRefused = true;
    query.delete('rubric_group');
    raw = await read<unknown>('/api/candidates/facets', query, signal);
  }
  const answer = readFacetsAnswer(raw);
  noteRubricField(answer.rubric !== undefined);
  noteGroupField(answer.group !== undefined);
  return answer;
}

/* ── Can the server count the candidate groups? ───────────────────────── */

/**
 * Decided from the counts answers, as the rubric capability is: the first answer decides, an
 * answer WITH `group` upgrades 'no' to 'yes', and two in a row without it downgrade 'yes'. 'no'
 * means an API older than the groups: the page then shows the legacy list, which works the
 * groups out itself, until a new /api/me answer asks again.
 */
let groupCapability: 'unknown' | 'yes' | 'no' = 'unknown';
let groupMissingInARow = 0;
const groupListeners = new Set<() => void>();

function noteGroupField(present: boolean): void {
  if (present) {
    groupMissingInARow = 0;
    setGroupCapability('yes');
    return;
  }
  if (groupCapability === 'unknown') {
    setGroupCapability('no');
    return;
  }
  groupMissingInARow += 1;
  if (groupMissingInARow >= 2) setGroupCapability('no');
}

function setGroupCapability(next: 'unknown' | 'yes' | 'no'): void {
  if (groupCapability === next) return;
  groupCapability = next;
  for (const listener of [...groupListeners]) listener();
}

export function serverGroupCapability(): 'unknown' | 'yes' | 'no' {
  return groupCapability;
}

/** The capability as a page reads it (re-renders when a counts answer changes it). */
export function useServerGroupCapability(): 'unknown' | 'yes' | 'no' {
  return useSyncExternalStore(
    (listener) => {
      groupListeners.add(listener);
      return () => groupListeners.delete(listener);
    },
    serverGroupCapability,
    serverGroupCapability,
  );
}

/** "Next not reviewed" after `currentId` in the list a query names (sanitized). */
export async function fetchCandidateReviewNext(listQuery: string, currentId: string, signal?: AbortSignal): Promise<CandidateReviewNextAnswer> {
  const query = new URLSearchParams(sanitizeListQuery(listQuery.startsWith('?') || listQuery === '' ? listQuery : `?${listQuery}`) ?? '');
  query.set('current', currentId);
  return readReviewNextAnswer(await read<unknown>('/api/candidates/review-next', query, signal));
}

/** "Next not reviewed" on the R1 review page, from the R1 list's query (sanitized). */
export async function fetchR1ReviewNext(listQuery: string, roundId: string, signal?: AbortSignal): Promise<R1ReviewNextAnswer> {
  const query = new URLSearchParams(sanitizeR1ListQuery(listQuery.startsWith('?') || listQuery === '' ? listQuery : `?${listQuery}`) ?? '');
  query.set('current', roundId);
  return readR1ReviewNextAnswer(await read<unknown>('/api/interview-rounds/review-next', query, signal));
}

/**
 * Whether the picker asks the server for this text: its longest word holds at least
 * `PICK_MIN_CHARS` characters (the server's own rule; a shorter query is not sent).
 */
export function pickable(q: string): boolean {
  return q.trim().split(/\s+/).some((word) => Array.from(word).length >= PICK_MIN_CHARS);
}

/** The booking panel's type-ahead (the caller checks `pickable`). Always a POST: the text is a name. */
export async function fetchCandidatePick(q: string, signal?: AbortSignal, limit: number = PICK_LIMIT): Promise<CandidatePickRow[]> {
  const query = new URLSearchParams({ q, limit: String(limit) });
  return readPickAnswer(await read<unknown>('/api/candidates/pick', query, signal, true));
}

/** The Dashboard's numbers in one answer. */
export async function fetchDashboardSummary(signal?: AbortSignal): Promise<DashboardSummaryAnswer> {
  return readDashboardSummary(await read<unknown>('/api/dashboard/summary', null, signal));
}

/* ── Keyset anchors (past row 2,000) ──────────────────────────────────── */

/**
 * Page n past the page-number limit is read `after` the last row of page n - 1, so each page past the
 * limit is reached from the one before it. The last id of every page read is kept here, in memory
 * only, per signed-in user and list (filters, size, sort): Back from a candidate returns to a keyset
 * page without walking again. A reload forgets them; the page then opens at the last numbered page.
 */
const ANCHOR_LISTS_MAX = 20;
const anchorStore = new Map<string, Map<number, string>>();

function anchorsFor(listKey: string): Map<number, string> {
  let anchors = anchorStore.get(listKey);
  if (!anchors) {
    anchors = new Map();
    anchorStore.set(listKey, anchors);
    while (anchorStore.size > ANCHOR_LISTS_MAX) anchorStore.delete(anchorStore.keys().next().value as string);
  }
  return anchors;
}

/** The candidate id page `page` is read after, or null when that page is not reachable from here. */
export function anchorFor(listKey: string, page: number): string | null {
  return anchorStore.get(listKey)?.get(page) ?? null;
}

/** Remember the last row of `page`, so page + 1 can be read after it. */
export function rememberAnchor(listKey: string, page: number, lastId: string): void {
  anchorsFor(listKey).set(page + 1, lastId);
}

/** Forget a list's anchors (an anchor was missing: the rows moved). */
export function forgetAnchors(listKey: string): void {
  anchorStore.delete(listKey);
}
