/**
 * The fake API's server-side Candidates list (M045 S11): the six reads the API answers while it runs
 * with CANDIDATE_LIST_MODE=server, computed from the SAME rows the legacy `GET /api/candidates` fake
 * answers and with the page's OWN functions (as the API's parity oracle does,
 * src/lib/candidate-list-server-oracle.test.ts), so a page drawn in either mode shows the same thing.
 *
 * The contract as the API builds it (routes/candidate-list.ts, routes/dashboard.ts, routes/r1.ts):
 *   - every route answers 404 `{ error: 'not_found' }` unless `db.me.serverCandidateList` is true
 *     (the switch), or while `serverListOf(db).off` is set (the API switched back mid-session);
 *   - an unknown key answers 422 `unsupported_filter` with `keys` (sorted) before anything else is
 *     checked; so does a key named in `serverListOf(db).unsupported`; `rubric_group` is known on facets
 *     only (`0` skips the group, `1` or absent counts it, anything else a 400); an API before 0194
 *     (`noRubricCounts`) knows neither `rubric` nor `rubric_group` and leaves `rubric` out of facets;
 *   - `rubric` over 2,048 characters is a 400; the first 50 choices are kept; a tick on a metric the
 *     agent does not offer in the scope (a retired one nobody there rated) is ignored;
 *   - a failed counts read is 503 `service_unavailable` (`rubricReadFails`);
 *   - `bucket` (0227) narrows every answer to the people of one bucket the viewer may open (buckets.ts);
 *     one they may not, or an unknown one, is the empty list; not a UUID is a 400. Older APIs: `unsupported`;
 *   - a request carrying search text (`q`) is a POST with the keys in a JSON body, and a GET with `q`
 *     is a 400; a repeated key is a 400; `role` must be a UUID;
 *   - a page number at or past row 2,000 answers `capped` with `total: null`;
 *   - both review-next answers carry `current_open`; the Dashboard summary carries `added_per_day`
 *     and `phone_progress_unknown`; the work queue's intents carry `candidate_name`;
 *   - a `job` the page would not offer (no such mapping) filters nothing;
 *   - the pick is POST only (a GET is a 400), admin only, body `q` and `limit` only, a word of 3+.
 * Every call is recorded by the harness (`app.calls`), so a spec can count requests per page.
 */
import type { Candidate } from '../../src/types';
// Only modules with no component in their imports: this program is type-checked without JSX
// (e2e/tsconfig.json). The page's filter, order and status rules are restated below from
// candidateFilters.ts and status.ts, on the shared dependency-free helpers.
import { matchesCandidateSearch } from '../../src/components/talent/candidateSearch';
import { addedAtOf, candidateStatusKeyOf, candidateStatusKeyParts, isInFlightShellOf } from '../../src/components/talent/status-key';
import { candidateMatchesJobState, type FilterableRole } from '../../src/lib/mapped-roles';
import { nextNotReviewed, othersNotReviewed, reviewQueueOf } from '../../src/lib/review-queue';
import {
  earlierDefinitionCount,
  matchesRubricFilter,
  offeredRubricMetrics,
  parseRubricParam,
  pruneRubricSelection,
  rubricLevelCounts,
  rubricScopeOf,
  rubricScoredCount,
} from '../../src/components/talent/rubricFilter';
import type { RubricMetric } from '../../src/types';
import type { Dataset } from './data';
import { bucketFilterMembers } from './buckets';

interface Req {
  method: string;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
}
interface Res {
  status: number;
  json?: unknown;
}
type Rows = (db: Dataset, roleId: string | null) => Candidate[];
/** A role's rubric metrics as the jobs answer lists them (api-router.ts `rubricMetricsOf`). */
type Metrics = (db: Dataset, roleId: string | null) => RubricMetric[];

/** Per-test switches for the fake server list. */
export interface ServerListSwitches {
  /** Answer 404 to every server route (the API was switched back). */
  off?: boolean;
  /** Filter keys the server "cannot apply": a request naming one answers 422. */
  unsupported?: string[];
  /** Answer `pending_refresh` with this many (the read model is a moment behind). */
  pending?: number;
  /** A search matches "more than 50,000": `total_capped` / `search_capped`, counts bounded at 50,000. */
  capped?: boolean;
  /** An API before 0194: the counts answer carries no `rubric` field (and `rubric` is an unknown key). */
  noRubricCounts?: boolean;
}

const SWITCHES = new WeakMap<Dataset, ServerListSwitches>();
/** The switches of this test's dataset (mutable). */
export function serverListOf(db: Dataset): ServerListSwitches {
  let switches = SWITCHES.get(db);
  if (!switches) {
    switches = {};
    SWITCHES.set(db, switches);
  }
  return switches;
}

/** The keys the list routes know (lib/candidate-list-query.ts LIST_FILTER_KEYS), and each route's own. */
const LIST_KEYS = ['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role', 'ashby', 'job', 'review', 'rubric', 'q', 'page', 'size', 'sort', 'dir',
  'group', 'added_from', 'added_to', 'scored_from', 'scored_to', 'lead', 'bucket'];
/** The keys an API before the candidate groups (2026-12-16) does not know (nor the lead type, 0218, nor the bucket, 0227). */
const GROUP_KEYS = ['group', 'added_from', 'added_to', 'scored_from', 'scored_to', 'lead', 'bucket'];

/** An API before 0194 does not know `rubric` (a 422); one before the groups (`db.noGroups`) not the group keys. */
const keysFor = (db: Dataset) =>
  LIST_KEYS.filter((key) => !(serverListOf(db).noRubricCounts && key === 'rubric') && !(noGroups(db) && GROUP_KEYS.includes(key)));
const noGroups = (db: Dataset) => (db as { noGroups?: boolean }).noGroups === true;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ok = (json: unknown): Res => ({ status: 200, json });
const NOT_FOUND: Res = { status: 404, json: { error: 'not_found' } };
const invalid = (message: string): Res => ({ status: 400, json: { error: { type: 'validation_error', message } } });

const on = (db: Dataset) => db.me.serverCandidateList === true && serverListOf(db).off !== true;


/* ── The page's reading of its URL and its rules (candidateFilters.ts), restated ─────────── */

const STATUS_ORDER = ['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined',
  'abandoned_no_answer', 'abandoned_hung_up', 'phone_failed', 'screening_abandoned', 'wrong_number', 'opted_out', 'phone_cancelled',
  'stage_conflict', 'archived_unscreened'];
const GROUP_ORDER = ['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'];
const IST_DAY = /^\d{4}-\d{2}-\d{2}$/;
const REC_ORDER = ['advance', 'hold', 'reject'];
const RESUME_ORDER = ['processing', 'needs_review', 'cancelled'];
const INTAKE_ORDER = ['resume_parsing', 'phone_parsing'];
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ListFilters {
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
  query: string;
  groups: string[];
  added: { from: string; to: string } | null;
  scored: { from: string; to: string } | null;
  lead: 'warm' | 'cold' | null;
}
interface ListView {
  page: number;
  size: number;
  sort: 'score' | 'date' | null;
  dir: 'asc' | 'desc';
}

const pickIn = (raw: string | null, order: readonly string[]) => {
  if (!raw) return [];
  const wanted = new Set(raw.split(',').map((x) => x.trim()));
  return order.filter((value) => wanted.has(value));
};

function parseList(params: URLSearchParams): { filters: ListFilters; view: ListView } {
  const role = params.get('role');
  const ashby = params.get('ashby');
  const job = params.get('job');
  const review = params.get('review');
  const collapsed = (params.get('q') ?? '').replace(/\s+/g, ' ').trim();
  const page = Number(params.get('page'));
  const size = Number(params.get('size'));
  const rawSort = params.get('sort');
  const sort = rawSort === 'score' || rawSort === 'date' ? rawSort : null;
  return {
    filters: {
      statuses: pickIn(params.get('status'), STATUS_ORDER),
      recommendations: pickIn(params.get('recommendation'), REC_ORDER),
      resumeReview: pickIn(params.get('resume'), RESUME_ORDER),
      intakeType: pickIn(params.get('intake'), INTAKE_ORDER),
      arriving: params.get('arriving') === '1',
      assessed: params.get('assessed') === '1',
      roleId: role && role.trim() ? role.trim() : null,
      jobState: ashby === 'active' || ashby === 'paused' ? ashby : null,
      jobId: job && CANONICAL_UUID.test(job) ? job : null,
      review: review === 'reviewed' || review === 'not_reviewed' ? review : null,
      query: Array.from(collapsed).slice(0, 100).join('').trim(),
      groups: pickIn(params.get('group'), GROUP_ORDER),
      added: dayRange(params.get('added_from'), params.get('added_to')),
      scored: dayRange(params.get('scored_from'), params.get('scored_to')),
      lead: params.get('lead') === 'warm' || params.get('lead') === 'cold' ? (params.get('lead') as 'warm' | 'cold') : null,
    },
    view: {
      page: Number.isInteger(page) && page > 0 ? page : 1,
      size: [10, 25, 50].includes(size) ? size : 10,
      sort,
      dir: sort !== null && params.get('dir') === 'asc' ? 'asc' : 'desc',
    },
  };
}

const statusKey = (c: Candidate) => candidateStatusKeyOf(c);
const isShell = (c: Candidate) => isInFlightShellOf(c);

/** Both days of a range (IST, inclusive); an open end reaches as far as it can. Null for none. */
function dayRange(from: string | null, to: string | null): { from: string; to: string } | null {
  const f = from && IST_DAY.test(from) ? from : null;
  const t = to && IST_DAY.test(to) ? to : null;
  return f || t ? { from: f ?? '0000-01-01', to: t ?? '9999-12-31' } : null;
}
/** The IST day of an instant (UTC+05:30). */
const istDay = (iso: unknown) =>
  typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(0, 10) : null;
const inDays = (iso: unknown, range: { from: string; to: string } | null) => {
  if (!range) return true;
  const day = istDay(iso);
  return day !== null && day >= range.from && day <= range.to;
};

/**
 * The group and status filters together, as the API applies them: with no group chosen a status is the
 * row's status key (or its Disconnected sub-status); with groups chosen a status narrows Disconnected only.
 */
function matchesGroupStatus(c: Candidate, f: ListFilters): boolean {
  const group = c.group ?? null;
  const sub = group === 'disconnected' ? c.group_sub ?? null : null;
  if (f.groups.length > 0 && !(group && f.groups.includes(group))) return false;
  if (f.statuses.length === 0) return true;
  if (f.groups.length > 0 && group !== 'disconnected') return true;
  if (sub !== null && f.statuses.includes(sub)) return true;
  return f.statuses.includes(statusKey(c));
}

function matchesList(c: Candidate, f: ListFilters, review: ListFilters['review']): boolean {
  if (!matchesGroupStatus(c, f)) return false;
  if (!inDays(c.created_at, f.added)) return false;
  if (f.scored && !inDays(c.scorecard_at, f.scored)) return false;
  if (f.recommendations.length > 0 && !(c.latest_recommendation && f.recommendations.includes(c.latest_recommendation))) return false;
  if (f.resumeReview.length > 0 && !(c.resume_review && f.resumeReview.includes(c.resume_review))) return false;
  if (f.intakeType.length > 0 && !(c.intake_type && f.intakeType.includes(c.intake_type))) return false;
  if (f.arriving && !isShell(c)) return false;
  if (f.assessed && c.latest_score == null) return false;
  if (review && c.review_state !== review) return false;
  return true;
}

function orderList(rows: readonly Candidate[], view: ListView, keepArrivals: boolean): Candidate[] {
  if (view.sort === null) return keepArrivals ? [...rows] : [...rows.filter((c) => !isShell(c)), ...rows.filter(isShell)];
  const keyOf = (c: Candidate): number | null => {
    if (view.sort === 'score') return c.latest_score ?? null;
    // The date added: ascending is oldest first, descending newest first.
    const added = addedAtOf(c.created_at);
    return added === null ? null : Date.parse(added);
  };
  const direction = view.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [x, y] = [keyOf(a), keyOf(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return (x - y) * direction;
  });
}

/** `anyPhoneProgressUnknown`: a row whose dial count is unknown and whose stored status is not settled. */
const phoneProgressUnknown = (rows: readonly Candidate[]) =>
  rows.some((c) => !candidateStatusKeyParts(c).settled && c.dial_count === null);

/** The request's keys: the query string for a GET, the JSON body for a POST; else the refusal. */
function paramsOf(req: Req, routeKeys: readonly string[] = [], known: readonly string[] = LIST_KEYS): URLSearchParams | Res {
  const keys = req.method === 'GET' ? [...new Set(req.query.keys())] : Object.keys(req.body ?? {});
  const unknown = keys.filter((key) => !known.includes(key) && !routeKeys.includes(key)).sort();
  if (unknown.length > 0) return { status: 422, json: { error: 'unsupported_filter', keys: unknown } };
  if (req.method === 'GET') {
    const keys = [...req.query.keys()];
    if (new Set(keys).size !== keys.length) return invalid('Query parameter validation failed');
    if ((req.query.get('q') ?? '') !== '') return invalid('Search text travels in a POST body');
    return req.query;
  }
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(req.body ?? {})) {
    if (typeof value !== 'string') return invalid('Request validation failed');
    out.set(key, value);
  }
  return out;
}

function refused(db: Dataset, params: URLSearchParams): Res | null {
  const role = params.get('role');
  if (role && role.trim() !== '' && !UUID.test(role.trim())) return invalid('Query parameter validation failed');
  const bucket = params.get('bucket');
  if (bucket && bucket.trim() !== '' && !UUID.test(bucket.trim())) return invalid('Query parameter validation failed');
  // The API's bound on the rubric value (S10b): over 2,048 characters is a 400.
  if ((params.get('rubric') ?? '').length > 2048) return invalid('Query parameter validation failed');
  const keys = (serverListOf(db).unsupported ?? []).filter((key) => params.has(key));
  return keys.length > 0 ? { status: 422, json: { error: 'unsupported_filter', keys } } : null;
}

/** What the page computes from the legacy list, for these keys (the oracle's rules). */
function listOf(db: Dataset, rows: Rows, metricsOf: Metrics, params: URLSearchParams) {
  const { filters: parsed, view } = parseList(params);
  // A job the page would not offer (no such mapping) filters nothing.
  const filters = parsed.jobId && !db.ashby.mappings.some((m) => m.id === parsed.jobId) ? { ...parsed, jobId: null } : parsed;
  // Every server row carries `rubric` (the ratings, or null), never absent.
  // The bucket (0227) narrows everything, the scope included; a bucket the viewer may not open is nobody.
  const bucket = (params.get('bucket') ?? '').trim();
  const members = bucket ? bucketFilterMembers(db, bucket) : null;
  const raw = rows(db, filters.roleId)
    .filter((c) => members === null || members.has(c.id))
    .map((c) => ({ ...c, rubric: c.rubric ?? null }) as Candidate);
  // The rubric filter (0194): only with a job applied whose agent has a rubric; keys it does not offer dropped.
  const jobRole = filters.jobId ? db.ashby.mappings.find((m) => m.id === filters.jobId)?.roleId || null : null;
  const metrics = jobRole ? metricsOf(db, jobRole) : [];
  const scope = jobRole && metrics.length > 0 ? rubricScopeOf(jobRole, metrics) : null;
  const roleById = new Map<string, FilterableRole>();
  const jobAll = filters.jobId ? raw.filter((c) => c.ashby_job_id === filters.jobId) : raw;
  // The lead type (0218) is scope, like the job: every count below takes it; the lane counts do not.
  const jobScoped = filters.lead ? jobAll.filter((c) => c.lead_lane === filters.lead) : jobAll;
  const candidates = filters.jobState
    ? jobScoped.filter((c) => candidateMatchesJobState(c, filters.jobState!, true, roleById))
    : jobScoped;
  // The ticks applied (0194 candidate_list_rubric_resolve): the first 50 choices, only on metrics the
  // agent OFFERS in this scope (owner, role, job, job state). A tick on a retired metric nobody in the
  // scope has a counted rating for is ignored, not answered with no rows.
  const offered = jobRole && scope ? offeredRubricMetrics(metrics, candidates, jobRole) : [];
  const ticks = scope ? pruneRubricSelection(parseRubricParam(params.get('rubric')).slice(0, 50), offered) : [];
  const rubricOk = (c: Candidate) => matchesRubricFilter(c, ticks, scope);
  const review = filters.review;
  const keepArrivals = filters.arriving || filters.resumeReview.length > 0 || filters.query !== '';
  const visible = candidates.filter((c) => matchesList(c, filters, review) && rubricOk(c) && matchesCandidateSearch(c, filters.query));
  const ordered = orderList(visible, view, keepArrivals);
  const reviewBase = candidates.filter((c) => matchesList(c, filters, null) && rubricOk(c) && matchesCandidateSearch(c, filters.query));
  // The groups' base: every filter but the group and status filters themselves.
  const groupBase = candidates.filter(
    (c) => matchesList(c, { ...filters, groups: [], statuses: [] }, review) && rubricOk(c) && matchesCandidateSearch(c, filters.query),
  );
  // The Rubric group, over the scope only (owner, role, job, job state): never narrowed by the ticks.
  const rubricGroup = jobRole && scope
    ? {
        role_id: jobRole,
        rated_total: rubricScoredCount(candidates, jobRole),
        earlier_version: earlierDefinitionCount(candidates, offered.map((m) => m.key), scope),
        metrics: metrics.map((m) => ({ key: m.key, counts: rubricLevelCounts(candidates, [m.key], scope).get(m.key) ?? [0, 0, 0, 0] })),
      }
    : null;
  const laneBase = jobAll.filter((c) => matchesList(c, filters, review) && rubricOk(c) && matchesCandidateSearch(c, filters.query));
  const lead = { all: laneBase.length, warm: laneBase.filter((c) => c.lead_lane === 'warm').length, cold: laneBase.filter((c) => c.lead_lane === 'cold').length };
  return { filters, view, candidates, jobScoped, roleById, visible, ordered, reviewBase, keepArrivals, rubricGroup, groupBase, lead };
}

function countBy(rows: readonly Candidate[], key: (c: Candidate) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of rows) {
    const k = key(c);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

const NOW = () => new Date().toISOString();

function page(db: Dataset, rows: Rows, metricsOf: Metrics, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  const params = paramsOf(req, ['after', 'before'], keysFor(db));
  if (!(params instanceof URLSearchParams)) return params;
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const { view, ordered } = listOf(db, rows, metricsOf, params);
  const after = params.get('after');
  const size = view.size;
  let slice: Candidate[] = [];
  let hasMore = false;
  let capped = false;
  let missing = false;
  if (after) {
    const at = ordered.findIndex((c) => c.id === after);
    if (at < 0) missing = true;
    else {
      slice = ordered.slice(at + 1, at + 1 + size);
      hasMore = at + 1 + size < ordered.length;
    }
  } else {
    const offset = (view.page - 1) * size;
    if (offset >= 2000) capped = true;
    else {
      slice = ordered.slice(offset, offset + size);
      hasMore = offset + size < ordered.length;
    }
  }
  const bounded = serverListOf(db).capped === true && params.get('q') !== null;
  return ok({
    rows: slice,
    page: after ? null : view.page,
    size,
    total: capped ? null : bounded ? 50000 : ordered.length,
    total_capped: bounded,
    has_more: hasMore,
    capped,
    page_limit: Math.floor(2000 / size),
    anchor_missing: missing,
    facts_as_of: NOW(),
    pending_refresh: serverListOf(db).pending ?? 0,
  });
}

function facets(db: Dataset, rows: Rows, metricsOf: Metrics, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  // `rubric_group=0`: the caller holds the job's Rubric group; it is not counted again (`skipped`).
  const params = paramsOf(req, serverListOf(db).noRubricCounts ? [] : ['rubric_group'], keysFor(db));
  if (!(params instanceof URLSearchParams)) return params;
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const group = params.get('rubric_group');
  if (group !== null && group !== '0' && group !== '1') return invalid('Query parameter validation failed');
  // A failed counts read (the legacy fake's `rubricReadFails`, here as the API really answers one): a
  // 503. The API has no "ratings read failed" answer of its own: its counts read stored facts only.
  if ((db as { rubricReadFails?: boolean }).rubricReadFails) return { status: 503, json: { error: 'service_unavailable' } };
  const { candidates, jobScoped, roleById, visible, reviewBase, rubricGroup, groupBase, lead } = listOf(db, rows, metricsOf, params);
  const arrivals = visible.filter(isShell);
  const oldest = arrivals.reduce<string | null>((o, c) => (o === null || c.created_at < o ? c.created_at : o), null);
  return ok({
    total: candidates.length,
    status: countBy(candidates, (c) => statusKey(c)),
    recommendation: countBy(candidates, (c) => c.latest_recommendation),
    resume_review: countBy(candidates, (c) => c.resume_review),
    intake_type: countBy(candidates, (c) => c.intake_type),
    assessed_total: candidates.filter((c) => Boolean(c.latest_recommendation)).length,
    assessed: candidates.filter((c) => c.latest_score != null).length,
    job_state: {
      all: jobScoped.length,
      active: jobScoped.filter((c) => candidateMatchesJobState(c, 'active', true, roleById)).length,
      paused: jobScoped.filter((c) => candidateMatchesJobState(c, 'paused', true, roleById)).length,
    },
    review: {
      all: reviewBase.length,
      not_reviewed: reviewBase.filter((c) => c.review_state === 'not_reviewed').length,
      reviewed: reviewBase.filter((c) => c.review_state === 'reviewed').length,
    },
    visible: serverListOf(db).capped === true && params.get('q') !== null ? 50000 : visible.length,
    arriving: { count: arrivals.length, oldest_created_at: oldest },
    phone_progress_unknown: phoneProgressUnknown(candidates),
    phone_searchable: candidates.some((c) => Boolean(c.phone_e164)),
    search_capped: serverListOf(db).capped === true && params.get('q') !== null,
    facts_as_of: NOW(),
    pending_refresh: serverListOf(db).pending ?? 0,
    // Always present from an API with this slice (null, the group, or the skipped form); only an API
    // before 0194 leaves it out.
    // The candidate groups (2026-12-16): left out by an API before them.
    ...(noGroups(db)
      ? {}
      : {
          group: countBy(groupBase, (c) => c.group),
          group_sub: countBy(groupBase.filter((c) => c.group === 'disconnected'), (c) => c.group_sub),
          group_total: groupBase.length,
          lead,
        }),
    ...(serverListOf(db).noRubricCounts
      ? {}
      : { rubric: rubricGroup && params.get('rubric_group') === '0' ? { role_id: rubricGroup.role_id, skipped: true } : rubricGroup }),
  });
}

function reviewNext(db: Dataset, rows: Rows, metricsOf: Metrics, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  const params = paramsOf(req, ['current'], keysFor(db));
  if (!(params instanceof URLSearchParams)) return params;
  const current = params.get('current');
  if (!current || !UUID.test(current)) return invalid('Query parameter validation failed');
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const { view, visible, reviewBase, keepArrivals } = listOf(db, rows, metricsOf, params);
  // The current one keeps its place even when it no longer matches (just marked): the server reads
  // its keys from the read model. The walk covers the list's not-reviewed rows.
  const placed = orderList(reviewBase.filter((c) => c.id === current || visible.includes(c)), view, keepArrivals);
  const open = new Set(visible.filter((c) => c.review_state === 'not_reviewed').map((c) => c.id));
  const queue = { ...reviewQueueOf(placed), open: placed.filter((c) => open.has(c.id)).map((c) => c.id) };
  return ok({
    next_id: nextNotReviewed(queue, current),
    others_not_reviewed: othersNotReviewed(queue, current).count,
    current_open: queue.open.includes(current),
    search_capped: false,
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

function pick(db: Dataset, rows: Rows, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  if (db.me.role === 'viewer') return { status: 403, json: { error: 'Insufficient permissions' } };
  if (req.method !== 'POST') return invalid('Request validation failed');
  if (Object.keys(req.body ?? {}).some((key) => key !== 'q' && key !== 'limit')) return invalid('Request validation failed');
  const q = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
  if (!q.split(/\s+/).some((word) => Array.from(word).length >= 3)) return invalid('Request validation failed');
  const limit = Number(req.body?.limit ?? 20);
  const found = rows(db, null).filter((c) => matchesCandidateSearch(c, q)).slice(0, limit);
  return ok({
    candidates: found.map((c) => ({
      id: c.id, name: c.name, role_id: c.role_id, status_key: statusKey(c),
      status: c.status, phone_state: c.phone_state ?? null, phone_state_reason: c.phone_state_reason ?? null, dial_count: c.dial_count ?? null,
    })),
  });
}

function dashboard(db: Dataset, rows: Rows): Res {
  if (!on(db)) return NOT_FOUND;
  const all = rows(db, null);
  const assessed = all.filter((c) => c.latest_score != null);
  const dist = { advance: 0, hold: 0, reject: 0 };
  for (const c of assessed) if (c.latest_recommendation) dist[c.latest_recommendation] += 1;
  return ok({
    total: all.length,
    arriving: all.filter(isShell).length,
    status: countBy(all, (c) => statusKey(c)),
    recommendation_distribution: dist,
    assessed_count: assessed.length,
    // The legacy fake's summary rounds to a whole number; the same here, so both modes read alike.
    average_score: assessed.length ? Math.round(assessed.reduce((s, c) => s + (c.latest_score ?? 0), 0) / assessed.length) : null,
    added_per_day: addedPerDay(all),
    phone_progress_unknown: phoneProgressUnknown(all),
    recent: all.slice(0, 5),
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

/** The 14 UTC days ending today (the frozen clock), oldest first, every day present. */
function addedPerDay(all: readonly Candidate[]): Array<{ day: string; count: number }> {
  const today = new Date(Date.now());
  today.setUTCHours(0, 0, 0, 0);
  return Array.from({ length: 14 }, (_, i) => {
    const day = new Date(today);
    day.setUTCDate(day.getUTCDate() - (13 - i));
    const ymd = day.toISOString().slice(0, 10);
    return { day: ymd, count: all.filter((c) => !Number.isNaN(Date.parse(c.created_at)) && new Date(c.created_at).toISOString().slice(0, 10) === ymd).length };
  });
}

/** The work queue's intents: in server mode each carries its candidate's name. */
export function notificationIntents(db: Dataset): unknown[] {
  if (!on(db)) return db.intents;
  return db.intents.map((intent) => ({
    ...intent,
    candidate_name: intent.candidate_id ? (db.candidates.find((c) => c.id === intent.candidate_id)?.name ?? null) : null,
  }));
}

type Handler = (req: { method: string; query: URLSearchParams; body: Record<string, unknown> | null }, db: Dataset) => Res;

/** The fake routes, given the legacy list's rows (api-router.ts's `GET /api/candidates`). */
export function candidateListServerRoutes(rows: Rows, metricsOf: Metrics): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/candidates/page', (req, db) => page(db, rows, metricsOf, req)],
    ['POST', '/api/candidates/page', (req, db) => page(db, rows, metricsOf, req)],
    ['GET', '/api/candidates/facets', (req, db) => facets(db, rows, metricsOf, req)],
    ['POST', '/api/candidates/facets', (req, db) => facets(db, rows, metricsOf, req)],
    ['GET', '/api/candidates/review-next', (req, db) => reviewNext(db, rows, metricsOf, req)],
    ['POST', '/api/candidates/review-next', (req, db) => reviewNext(db, rows, metricsOf, req)],
    ['GET', '/api/candidates/pick', (req, db) => pick(db, rows, req)],
    ['POST', '/api/candidates/pick', (req, db) => pick(db, rows, req)],
    ['GET', '/api/dashboard/summary', (_req, db) => dashboard(db, rows)],
  ];
}

/** `GET /api/interview-rounds/review-next`, by the API's rules (lib/r1/review-next.ts). */
export function r1ReviewNext(
  query: URLSearchParams,
  db: Dataset,
  readQueue: (query: URLSearchParams, db: Dataset) => { status: number; json?: unknown },
): Res {
  if (!on(db)) return NOT_FOUND;
  const current = query.get('current');
  if (!current || !UUID.test(current)) return { status: 400, json: { error: 'invalid_query' } };
  const view = query.get('view');
  const read = new URLSearchParams({ view: 'to-review', page_size: '50' });
  if (view === 'in-progress' || view === 'reviewed' || view === 'all') {
    read.set('sort', 'oldest');
  } else {
    read.set('sort', query.get('sort') === 'newest' ? 'newest' : 'oldest');
    const listPage = /^[1-9]\d{0,5}$/.test(query.get('page') ?? '') ? Number(query.get('page')) : 1;
    read.set('page', String(Math.floor(((listPage - 1) * 25) / 50) + 1));
    if (query.get('dry_runs') === 'include') read.set('dry_runs', 'include');
  }
  const answer = readQueue(read, db).json as { rounds: Array<{ id: string; review_mark?: unknown }>; counts?: Record<string, number> | null };
  const viewSize = answer.counts?.['to-review'];
  const order = answer.rounds.map((round) => round.id);
  if (typeof viewSize !== 'number') return ok({ available: false, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: false });
  const open = answer.rounds.filter((round) => round.review_mark == null).map((round) => round.id);
  const beyond = Math.max(0, viewSize - order.length);
  const queue = { order, open, ...(beyond > 0 ? { beyond } : {}) };
  const others = othersNotReviewed(queue, current);
  return ok({ available: true, next_id: nextNotReviewed(queue, current), others_not_reviewed: others.count, at_least: others.atLeast, beyond: beyond > 0, current_open: open.includes(current) });
}
