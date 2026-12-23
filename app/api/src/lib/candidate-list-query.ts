/**
 * lib/candidate-list-query.ts — the Candidates list's URL, read on the server (M045 S10).
 *
 * The server-side list endpoints (routes/candidate-list.ts) take the SAME keys the Candidates page
 * writes to its own address (web/src/components/talent/candidateFilters.ts: status, recommendation,
 * resume, intake, arriving, assessed, role, ashby, job, review, rubric, ta, q, then page, size, sort, dir), so a
 * list address, the "Next not reviewed" hand-over and a server request are one thing. GET carries them
 * in the query string WITHOUT `q`; a request with search text is a POST with the same keys in a JSON
 * body (a name goes in no URL: lib/r1/queue.ts says why). This module reads them EXACTLY as the page
 * reads its address (`parseCandidateFilters`, `parseCandidateListView`, `normalizeCandidateQuery`):
 * unknown values inside a known key are dropped, as the page drops them. The vocabularies below are
 * copies of the web's (the API may not import the web's source); the parity test
 * (candidate-list-server-parity.test.ts) checks this reading against the web's own on every case of the
 * oracle file the web writes (web/src/lib/candidate-list-server-oracle.test.ts).
 *
 * A KEY THE SERVER DOES NOT UNDERSTAND IS NEVER IGNORED: it may be a filter, and answering unfiltered
 * rows under an active filter chip would be wrong. Such a request is answered 422
 * `{ error: 'unsupported_filter', keys }` and the web uses the legacy list for that query
 * (`unsupportedListKeys`). No key is deliberately ignorable today (IGNORABLE_LIST_KEYS).
 *
 * Validation, before any meaning: every key is a single string of bounded length (a repeated key is a
 * 400), no value holds a NUL character, `role` must be a UUID (the legacy list refuses any other role
 * id with a 400 too), a phone search holds at most 64 digits. Nothing here reads the database.
 *
 * The search text is split on whitespace here and NOT folded: the SQL folds each term with the fold of
 * the stored text (0191 candidate_list_params), so both sides are folded alike.
 *
 * Then `buildCandidateListQuery` turns the reading and the AUTHENTICATED principal into the query
 * object every SQL read of migration 0191 takes: the owner scope (null: every candidate), `staff` (the phone
 * reason and the staff status key) and `with_phone` (admins and interviewers: phone numbers and phone-digit
 * search) come from the principal, never from the request.
 *
 * THE RUBRIC FILTER (0194, `rubric=<key>:<levels>;<key>:<levels>`, levels 1..4 joined by `.`) is read
 * exactly as the page reads it (rubricFilter.ts parseRubricParam): a malformed entry, an unknown level or
 * a repeated key is dropped, never refused. The SQL then keeps only the metrics the applied job's agent
 * offers and fills in each one's current definition (0194 candidate_list_rubric_resolve); with no job the
 * ticks change nothing, as on the page.
 *
 * THE TA DECISION FILTER (0198, `ta=accepted,pending`) is read as the page reads it (candidateFilters.ts):
 * unknown values dropped, the closed order kept. It ANDs with the recommendation filter (the panel nests it
 * under "AI recommendation"). While CANDIDATE_TA_DECISION is off the key is not understood: a request that
 * carries it is answered 422 `unsupported_filter`, as an older API answers it, and the web falls back to
 * the legacy list (which then shows the chip as not available, never a quietly wider list).
 *
 * THE CANDIDATE GROUPS AND THE DATE FILTERS (0207, owner 2026-12-16). `group=select,reject` is a subset of
 * the eight groups (candidate-group.ts), unknown values dropped, the bar's order kept, as the page reads it.
 * `status=` keeps every status key and also takes the Disconnected sub-statuses that are not status keys
 * (`stage_conflict`, `archived_unscreened`); with groups chosen it narrows Disconnected only (the page's
 * matchesGroupAndStatus, applied in SQL). `added_from` / `added_to` (the Date column) and `scored_from` /
 * `scored_to` (the scorecard date) are YYYY-MM-DD India days, inclusive: the page writes `added=7d` and the
 * like in its own address and resolves them with the India clock before it asks (lib/candidate-list-server.ts
 * serverFilterParams). Unlike the page's presets, a date the server is sent is never dropped: a malformed
 * day, a day that does not exist or a start after its end is a 400, so a list is never quietly wider than
 * its chip. `ashby=active|paused` is still read (older tabs, old links); the page no longer sends it.
 *
 * THE LEAD LANE (0218, owner 2026-12-17). `lead=cold|warm`: New Lead (cold) or Hello Christy (warm) leads, from
 * the link the row takes its job from (lib/candidate-lead-lane.ts). Any other value is dropped, as the page does.
 *
 * THE BUCKET (0227, owner 2026-12-19). `bucket=<id>`: only the people of one candidate bucket (lib/buckets.ts), together
 * with every other filter, the sort, the counts and the walk. The id is one UUID (any case, answered lower-case); one that
 * is not a UUID is a 400, never dropped: a dropped filter would show EVERYBODY under a chip that says one bucket. Whether
 * the acting user may open that bucket is decided in SQL (candidate_list_bucket): `bucket_user` in the SQL query is the
 * authenticated principal's id, set by `buildCandidateListQuery` and in no request key (a request that carries it is 422,
 * as for any unknown key). A bucket the user cannot open, an archived one and an unknown one all answer the same empty
 * list (total 0). A database before 0227 would ignore the key: its answer lacks `bucket_ready`, and the read turns that
 * into 422 `unsupported_filter` naming `bucket`, never a wider list.
 *
 * THE REVIEW PRIORITY (0244, M058). `priority=high,medium` narrows TA-pending candidates to those review
 * priority bands (lib/ta-priority/); it implies TA pending (a non-pending candidate matches only through `ta`).
 * Read as the page reads it: unknown values dropped, the order high, medium, low kept, and ABSENT from the
 * filters (and from the SQL query object) when none is left, so every older query is byte-identical. Understood
 * only while TA_PRIORITY_ENABLED is on and CANDIDATE_TA_DECISION is not off: otherwise 422 `unsupported_filter`
 * naming `priority`, and the web uses the legacy list. A database before 0244 is answered the same 422 by the
 * read (candidate-list-read.ts), never a wider list.
 */
import { z } from 'zod';
import { isTaDecisionEnabled, TA_DECISIONS, type TaDecision } from './candidate-ta-decision.js';
import { isTaPriorityEnabled } from './ta-priority/config.js';
import { TA_PRIORITY_BANDS, type Band as TaPriority } from './ta-priority/banding.js';
import { CANDIDATE_GROUP_ORDER, type CandidateGroup } from './candidate-facts/candidate-group.js';
import { isLeadLane, type LeadLane } from './candidate-lead-lane.js';
import { hasFullAccess, ownerFilterOf } from './rbac.js';

/** The display status keys, in the page's order (candidateFilters.ts CANDIDATE_STATUS_ORDER). */
export const CANDIDATE_STATUS_ORDER = [
  'new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined',
  'abandoned_no_answer', 'abandoned_hung_up', 'phone_failed', 'screening_abandoned', 'wrong_number',
  'opted_out', 'phone_cancelled',
] as const;
/**
 * Every value `status=` takes (candidateFilters.ts STATUS_FILTER_ORDER): the status keys, then the
 * Disconnected sub-statuses that are not status keys themselves (0207; `stage_conflict` is the routing
 * work's "Not called" key).
 */
export const STATUS_FILTER_ORDER = [...CANDIDATE_STATUS_ORDER, 'stage_conflict', 'archived_unscreened'] as const;
/** The candidate groups, in the bar's order (0207). */
export const GROUP_ORDER: readonly CandidateGroup[] = CANDIDATE_GROUP_ORDER;
export const RECOMMENDATION_ORDER = ['advance', 'hold', 'reject'] as const;
/** The resume-review filter's values (ResumeReviewBadge.tsx RESUME_REVIEW_ORDER): `ready` is not one. */
export const RESUME_REVIEW_ORDER = ['processing', 'needs_review', 'cancelled'] as const;
export const INTAKE_TYPE_ORDER = ['resume_parsing', 'phone_parsing'] as const;
/** The TA decision filter's values (candidateFilters.ts TA_ORDER, 0198). */
export const TA_ORDER: readonly TaDecision[] = TA_DECISIONS;
/** The review priority filter's values (0244), in the page's order. */
export const TA_PRIORITY_ORDER: readonly TaPriority[] = TA_PRIORITY_BANDS;
export const PAGE_SIZES = [10, 25, 50] as const;
/** Longest search the URL contract keeps, in code points. */
export const CANDIDATE_QUERY_MAX = 100;
/** No page is read past this row by its number (design 3m); keyset continues from there. */
export const LIST_OFFSET_CAP = 2000;
/** The booking panel's type-ahead: fewest characters, and its row bounds. */
export const PICK_MIN_CHARS = 3;
export const PICK_DEFAULT_LIMIT = 20;
export const PICK_MAX_LIMIT = 50;

/** Fewest digits a token needs before it is tried against the phone (candidateSearch.ts). */
export const PHONE_MIN_DIGITS = 4;
const PHONE_TOKEN = /^[\d\s+().-]+$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** No value may hold a NUL character (Postgres text cannot). */
const NO_NUL = (v: string | undefined) => v === undefined || !v.includes('\u0000');
const text = (max: number) => z.string().max(max).refine(NO_NUL, 'must not hold a NUL character').optional();

/** The list keys the server understands (the page's own address keys). */
export const LIST_FILTER_KEYS = [
  'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role', 'ashby', 'job', 'review', 'rubric',
  'ta', 'group', 'added_from', 'added_to', 'scored_from', 'scored_to', 'lead', 'bucket', 'priority', 'q', 'page', 'size', 'sort',
  'dir',
] as const;

/** Whether the review priority (0244) is served: its own switch, and the TA decision it narrows. */
export function isTaPriorityServed(): boolean {
  return isTaPriorityEnabled() && isTaDecisionEnabled();
}

/**
 * The keys understood only while their switch is on (0198 `ta`: CANDIDATE_TA_DECISION; 0244 `priority`:
 * TA_PRIORITY_ENABLED and CANDIDATE_TA_DECISION).
 */
function switchedOffListKeys(): ReadonlySet<string> {
  const off = new Set<string>();
  if (!isTaDecisionEnabled()) off.add('ta');
  if (!isTaPriorityServed()) off.add('priority');
  return off;
}

/** Keys that change nothing about which rows, counts or walk are answered, and may be ignored: none today. */
export const IGNORABLE_LIST_KEYS: readonly string[] = [];

/**
 * The keys of a request the server does not understand (sorted), given the extra keys its route takes
 * (`after`, `before`, `current`). Every one of them is a possible filter: never ignored (422).
 */
export function unsupportedListKeys(raw: Record<string, unknown>, routeKeys: readonly string[] = []): string[] {
  const off = switchedOffListKeys();
  const known = new Set<string>([...LIST_FILTER_KEYS, ...IGNORABLE_LIST_KEYS, ...routeKeys].filter((key) => !off.has(key)));
  return Object.keys(raw).filter((key) => !known.has(key)).sort();
}

/**
 * The list's keys, each one string of bounded length. A key sent twice is an array and is refused.
 * Unknown keys are refused before this runs (`unsupportedListKeys`, 422).
 */
export const candidateListQuerySchema = z.object({
  status: text(1024),
  recommendation: text(256),
  resume: text(256),
  intake: text(256),
  arriving: text(8),
  assessed: text(8),
  // The legacy list refuses a role id that is not a UUID; so does this.
  role: text(64).refine((v) => v === undefined || v.trim() === '' || ANY_CASE_UUID.test(v.trim()), 'must be a valid UUID'),
  ashby: text(16),
  job: text(64),
  review: text(32),
  rubric: text(2048),
  ta: text(64),
  group: text(256),
  added_from: text(16),
  added_to: text(16),
  scored_from: text(16),
  scored_to: text(16),
  lead: text(16),
  // A bucket id (0227): a value that is not a UUID is refused, not dropped (a dropped bucket would list everybody).
  bucket: text(40).refine((v) => v === undefined || v.trim() === '' || ANY_CASE_UUID.test(v.trim()), 'must be a valid UUID'),
  priority: text(32),
  q: text(1000),
  page: text(32),
  size: text(8),
  sort: text(16),
  dir: text(8),
});

/**
 * The list's sorts (candidateFilters.ts CandidateSortKey): by score, and by the date the candidate was
 * added. `waiting` (the Date column's name before 2026-12-15) is no longer a sort: an old `sort=waiting`
 * address reads as no sort, as any unknown value does.
 */
export type CandidateSortKey = 'score' | 'date';

export interface CandidateListFilters {
  statuses: string[];
  recommendations: string[];
  resumeReview: string[];
  intakeType: string[];
  arriving: boolean;
  assessed: boolean;
  roleId: string | null;
  jobState: 'active' | 'paused' | null;
  jobId: string | null;
  review: 'reviewed' | 'not_reviewed' | null;
  /** The ticked rubric ratings (0194), as the page reads them; empty when none is ticked. */
  rubric: RubricChoice[];
  /** The ticked TA decisions (0198), in TA_ORDER; empty when none is ticked. */
  taDecisions: TaDecision[];
  /** The chosen candidate groups (0207), in GROUP_ORDER; absent when none is chosen (as the page reads it). */
  groups?: CandidateGroup[];
  /** The date-added range (0207): India days, inclusive, either end open; absent for any time. */
  added?: DayRange;
  /** The scorecard-date range (0207), as `added`. */
  scored?: DayRange;
  /** The lead lane (0218); absent for every lead. */
  lead?: LeadLane;
  /** The bucket (0227), one lower-case UUID; absent for no bucket filter. */
  bucket?: string;
  /** The review priority bands (0244), in TA_PRIORITY_ORDER; absent when none is chosen. Implies TA pending. */
  taPriorities?: TaPriority[];
  query: string;
}

/** A range of India days (YYYY-MM-DD), inclusive; null for an open end. Never both null. */
export interface DayRange {
  from: string | null;
  to: string | null;
}

export type RubricLevel = 1 | 2 | 3 | 4;

/** One metric's ticked ratings: levels ascending, never empty (rubricFilter.ts RubricChoice). */
export interface RubricChoice {
  key: string;
  levels: RubricLevel[];
}

/** The facets-only `rubric_group` value: '0' skips the Rubric group, '1' (the default) computes it. */
export const RUBRIC_GROUP_VALUES = ['0', '1'] as const;

/** Most ticked metrics the server takes; more than any agent has (the SQL refuses more than 64). */
export const RUBRIC_MAX_CHOICES = 50;
export const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
const RUBRIC_LEVELS: ReadonlySet<string> = new Set(['1', '2', '3', '4']);

/**
 * The `rubric` value as the page reads it (rubricFilter.ts parseRubricParam): entries split on `;`, each
 * `<key>:<levels>`; an entry without `:`, with a malformed key, a repeated key, or any level outside 1..4
 * is dropped; levels are deduplicated and sorted. Never throws. At most RUBRIC_MAX_CHOICES are kept.
 */
export function parseRubricParam(raw: string | null | undefined): RubricChoice[] {
  if (!raw) return [];
  const out: RubricChoice[] = [];
  for (const entry of raw.split(';')) {
    const at = entry.indexOf(':');
    if (at < 0) continue;
    const key = entry.slice(0, at).trim();
    if (!METRIC_KEY_RE.test(key) || out.some((c) => c.key === key)) continue;
    const parts = entry.slice(at + 1).split('.').map((x) => x.trim());
    if (parts.some((x) => !RUBRIC_LEVELS.has(x))) continue;
    const levels = [...new Set(parts.map(Number))].sort((a, b) => a - b) as RubricLevel[];
    if (levels.length > 0) out.push({ key, levels });
    if (out.length >= RUBRIC_MAX_CHOICES) break;
  }
  return out;
}

export interface CandidateListView {
  page: number;
  size: number;
  sort: CandidateSortKey | null;
  dir: 'asc' | 'desc';
}

export type CandidateListQueryRaw = z.infer<typeof candidateListQuerySchema>;

/** Canonical search text: trimmed, whitespace runs collapsed, at most 100 code points. */
export function normalizeCandidateQuery(raw: string | null | undefined): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return Array.from(collapsed).slice(0, CANDIDATE_QUERY_MAX).join('').trim();
}

function digitsOf(value: string): string {
  return value.replace(/\D/g, '');
}

/** The digits a phone-shaped text searches for, or null (candidateSearch.ts `phoneMatches`). */
function phoneDigitsOf(value: string): string | null {
  if (!PHONE_TOKEN.test(value)) return null;
  const digits = digitsOf(value);
  return digits.length >= PHONE_MIN_DIGITS ? digits : null;
}

function pick<T extends string>(raw: string | undefined, order: readonly T[]): T[] {
  if (!raw) return [];
  const wanted = new Set(raw.split(',').map((x) => x.trim()));
  return order.filter((value) => wanted.has(value));
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A YYYY-MM-DD calendar day that exists, or null. */
export function calendarDayOf(raw: string | undefined): string | null | 'invalid' {
  if (raw === undefined || raw.trim() === '') return null;
  const m = DAY.exec(raw.trim());
  if (!m) return 'invalid';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (y < 2000 || y > 9999 || date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return 'invalid';
  return raw.trim();
}

/** A date range from its two keys: absent when neither is given, 'invalid' for a bad day or a start after its end. */
function dayRangeOf(fromRaw: string | undefined, toRaw: string | undefined): DayRange | null | 'invalid' {
  const from = calendarDayOf(fromRaw);
  const to = calendarDayOf(toRaw);
  if (from === 'invalid' || to === 'invalid') return 'invalid';
  if (from === null && to === null) return null;
  if (from !== null && to !== null && from > to) return 'invalid';
  return { from, to };
}

export type ParsedCandidateList =
  | { ok: true; filters: CandidateListFilters; view: CandidateListView }
  | { ok: false; field: string };

/** The page's reading of its own address (parseCandidateFilters + parseCandidateListView). */
export function parseCandidateListQuery(raw: CandidateListQueryRaw): ParsedCandidateList {
  const role = raw.role?.trim() ?? '';
  if (role !== '' && !ANY_CASE_UUID.test(role)) return { ok: false, field: 'role' };
  const page = Number(raw.page);
  const size = Number(raw.size);
  const sort = raw.sort === 'score' || raw.sort === 'date' ? raw.sort : null;
  const added = dayRangeOf(raw.added_from, raw.added_to);
  if (added === 'invalid') return { ok: false, field: 'added' };
  const scored = dayRangeOf(raw.scored_from, raw.scored_to);
  if (scored === 'invalid') return { ok: false, field: 'scored' };
  const groups = pick(raw.group, GROUP_ORDER);
  const lead = raw.lead?.trim();
  const bucket = raw.bucket?.trim() ?? '';
  if (bucket !== '' && !ANY_CASE_UUID.test(bucket)) return { ok: false, field: 'bucket' };
  const taPriorities = pick(raw.priority, TA_PRIORITY_ORDER);
  return {
    ok: true,
    filters: {
      statuses: pick(raw.status, STATUS_FILTER_ORDER),
      recommendations: pick(raw.recommendation, RECOMMENDATION_ORDER),
      resumeReview: pick(raw.resume, RESUME_REVIEW_ORDER),
      intakeType: pick(raw.intake, INTAKE_TYPE_ORDER),
      arriving: raw.arriving === '1',
      assessed: raw.assessed === '1',
      roleId: role === '' ? null : role.toLowerCase(),
      jobState: raw.ashby === 'active' || raw.ashby === 'paused' ? raw.ashby : null,
      jobId: raw.job && CANONICAL_UUID.test(raw.job) ? raw.job : null,
      review: raw.review === 'reviewed' || raw.review === 'not_reviewed' ? raw.review : null,
      rubric: parseRubricParam(raw.rubric),
      taDecisions: pick(raw.ta, TA_ORDER),
      // Only when given, as the page reads its address (an older address reads exactly as it did).
      ...(groups.length > 0 ? { groups } : {}),
      ...(added ? { added } : {}),
      ...(scored ? { scored } : {}),
      ...(isLeadLane(lead) ? { lead } : {}),
      ...(bucket !== '' ? { bucket: bucket.toLowerCase() } : {}),
      ...(taPriorities.length > 0 ? { taPriorities } : {}),
      query: normalizeCandidateQuery(raw.q),
    },
    view: {
      page: Number.isInteger(page) && page > 0 ? page : 1,
      size: (PAGE_SIZES as readonly number[]).includes(size) ? size : 10,
      sort,
      dir: sort !== null && raw.dir === 'asc' ? 'asc' : 'desc',
    },
  };
}

/** The search as the SQL takes it: the page's terms (unfolded), each one's phone digits, the whole query's. */
export interface CandidateListSearch {
  tokens: string[];
  phoneTokens: Array<string | null>;
  wholePhone: string | null;
}

export function candidateListSearch(query: string): CandidateListSearch {
  // Split as the page splits (whitespace), but not folded: the SQL folds each term with the stored
  // text's fold. Folding never changes whitespace or digits, so the terms and their phone digits are
  // the page's.
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { tokens: [], phoneTokens: [], wholePhone: null };
  return { tokens, phoneTokens: tokens.map(phoneDigitsOf), wholePhone: phoneDigitsOf(query.trim()) };
}

/** Most digits a phone search may hold (the SQL refuses more). */
export const PHONE_MAX_DIGITS = 64;

/** True when a phone search would hold more digits than the SQL takes (answered 400). */
export function phoneSearchTooLong(search: CandidateListSearch): boolean {
  return [search.wholePhone, ...search.phoneTokens].some((d) => typeof d === 'string' && d.length > PHONE_MAX_DIGITS);
}

/** The booking pick's rule: at least 3 characters after trimming, and a term of at least 3. */
export function pickQueryUsable(query: string): boolean {
  const normalized = normalizeCandidateQuery(query);
  if (Array.from(normalized).length < PICK_MIN_CHARS) return false;
  return normalized.split(/\s+/).some((term) => Array.from(term).length >= PICK_MIN_CHARS);
}

export type CandidateListOrder =
  | 'default' | 'arrivals_in_place' | 'score_desc' | 'score_asc' | 'waiting_desc' | 'waiting_asc';

/**
 * The page's order (orderCandidates): no sort keeps arrivals after the named rows unless the view
 * asks for them (`arriving`, a resume-review filter or a search); a sort and its direction.
 *
 * The order names are 0191's (candidate_list_order_sql, its keyset and indexes), which no longer match
 * the column: 0191's `waiting_*` orders are by `waiting_since`, which holds the date added since facts
 * version 5. `waiting_desc` ("longest waiting first") is `waiting_since` ASCENDING, so the Date sort maps
 * across: date asc (oldest first) is `waiting_desc`, date desc (newest first) is `waiting_asc`. Every
 * case is spelled out, with no cast, so a sort or direction this switch does not map fails to compile
 * instead of reaching the SQL as an order it refuses (22023, a 400 on every Date sort).
 */
export function candidateListOrder(filters: CandidateListFilters, view: Pick<CandidateListView, 'sort' | 'dir'>): CandidateListOrder {
  switch (view.sort) {
    case null: {
      const keepArrivals = filters.arriving || filters.resumeReview.length > 0 || filters.query !== '';
      return keepArrivals ? 'arrivals_in_place' : 'default';
    }
    case 'score':
      switch (view.dir) {
        case 'desc': return 'score_desc';
        case 'asc': return 'score_asc';
        default: return unmapped(view.dir);
      }
    case 'date':
      switch (view.dir) {
        case 'desc': return 'waiting_asc';
        case 'asc': return 'waiting_desc';
        default: return unmapped(view.dir);
      }
    default:
      return unmapped(view.sort);
  }
}

/** Compile-time exhaustiveness for candidateListOrder: reached only by a value its switch does not map. */
function unmapped(value: never): never {
  throw new Error(`candidate_list_order_unmapped:${String(value)}`);
}

/** Who is asking, as authenticated: the only source of the scope and the redactions. */
export interface CandidateListPrincipal {
  id: string;
  appRole: 'admin' | 'interviewer' | 'viewer';
}

/** The query object of every 0191 read. */
export interface CandidateListSqlQuery {
  owner_id: string | null;
  staff: boolean;
  with_phone: boolean;
  statuses: string[];
  recommendations: string[];
  resume: string[];
  intake: string[];
  arriving: boolean;
  assessed: boolean;
  role_id: string | null;
  job_id: string | null;
  job_state: 'enabled' | 'paused' | null;
  review: 'reviewed' | 'not_reviewed' | null;
  /** The ticked rubric ratings (0194): the SQL keeps those the applied job's agent offers. */
  rubric: RubricChoice[];
  /** Facets only (0194): false skips the Rubric group's pass. Absent elsewhere. */
  rubric_group?: boolean;
  /** The ticked TA decisions (0198): ANDed with the recommendation filter. */
  ta: TaDecision[];
  /** The chosen candidate groups (0207); the status filter then narrows Disconnected only. */
  groups: CandidateGroup[];
  /** The 0207 date ranges: India days, inclusive; null for an open end (0207 candidate_list_groups). */
  added_from: string | null;
  added_to: string | null;
  scored_from: string | null;
  scored_to: string | null;
  /** The lead lane (0218 candidate_list_lead); null for every lead. */
  lead: LeadLane | null;
  /** The bucket (0227 candidate_list_bucket); null for no bucket filter. */
  bucket: string | null;
  /**
   * Who is asking, for the bucket's access check in SQL (0227): ALWAYS the authenticated principal's id, set here and
   * only when a bucket is asked for. It is in no request key, so a request cannot name another user.
   */
  bucket_user: string | null;
  /**
   * The review priority bands (0244): narrows TA-pending rows to these bands (the SQL turns them into
   * `pending_<band>` codes of the TA filter). PRESENT ONLY WHEN SET, so every older query object is unchanged.
   */
  ta_priority?: TaPriority[];
  /** The search terms (the page's tokens). Named `terms` in the query object. */
  terms: string[];
  phone_terms: Array<string | null>;
  whole_phone: string | null;
  order: CandidateListOrder;
}

export function buildCandidateListQuery(
  principal: CandidateListPrincipal,
  filters: CandidateListFilters,
  view: Pick<CandidateListView, 'sort' | 'dir'>,
): CandidateListSqlQuery {
  const staff = principal.appRole === 'admin' || principal.appRole === 'interviewer';
  // A viewer gets no phone number (redactCandidatePhone), and cannot search by it either: otherwise a
  // search would tell anyone else whether a number belongs to a candidate.
  const withPhone = hasFullAccess(principal.appRole);
  const search = candidateListSearch(filters.query);
  return {
    owner_id: ownerFilterOf(principal),
    staff,
    with_phone: withPhone,
    statuses: [...filters.statuses],
    recommendations: [...filters.recommendations],
    resume: [...filters.resumeReview],
    intake: [...filters.intakeType],
    arriving: filters.arriving,
    assessed: filters.assessed,
    role_id: filters.roleId,
    job_id: filters.jobId,
    job_state: filters.jobState === 'active' ? 'enabled' : filters.jobState === 'paused' ? 'paused' : null,
    review: filters.review,
    rubric: filters.rubric.map((c) => ({ key: c.key, levels: [...c.levels] })),
    ta: [...filters.taDecisions],
    groups: [...(filters.groups ?? [])],
    added_from: filters.added?.from ?? null,
    added_to: filters.added?.to ?? null,
    scored_from: filters.scored?.from ?? null,
    scored_to: filters.scored?.to ?? null,
    lead: filters.lead ?? null,
    bucket: filters.bucket ?? null,
    bucket_user: filters.bucket ? principal.id : null,
    ...(filters.taPriorities && filters.taPriorities.length > 0 ? { ta_priority: [...filters.taPriorities] } : {}),
    terms: search.tokens,
    phone_terms: withPhone ? search.phoneTokens : search.tokens.map(() => null),
    whole_phone: withPhone ? search.wholePhone : null,
    order: candidateListOrder(filters, view),
  };
}

/** The empty reading (no filter, the first page): the Dashboard's and the pick's base. */
export const NO_CANDIDATE_FILTERS: CandidateListFilters = Object.freeze({
  statuses: [], recommendations: [], resumeReview: [], intakeType: [], arriving: false, assessed: false,
  roleId: null, jobState: null, jobId: null, review: null, rubric: [], taDecisions: [], query: '',
}) as CandidateListFilters;

/** A candidate or round id as the review walk takes it: any case, answered lower-case; null otherwise. */
export function reviewIdOf(value: unknown): string | null {
  return typeof value === 'string' && ANY_CASE_UUID.test(value) ? value.toLowerCase() : null;
}
