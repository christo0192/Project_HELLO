/**
 * The fake API's server-side Candidates list (M045 S11): the six reads the API answers while it runs
 * with CANDIDATE_LIST_MODE=server, computed from the SAME rows the legacy `GET /api/candidates` fake
 * answers and with the page's OWN functions (as the API's parity oracle does,
 * src/lib/candidate-list-server-oracle.test.ts), so a page drawn in either mode shows the same thing.
 *
 * The contract as the API builds it (routes/candidate-list.ts, routes/dashboard.ts, routes/r1.ts):
 *   - every route answers 404 `{ error: 'not_found' }` unless `db.me.serverCandidateList` is true
 *     (the switch), or while `serverListOf(db).off` is set (the API switched back mid-session);
 *   - a request carrying search text (`q`) is a POST with the keys in a JSON body, and a GET with `q`
 *     is a 400; a repeated key is a 400; `role` must be a UUID;
 *   - a key named in `serverListOf(db).unsupported` answers 422 `unsupported_filter` (the rubric
 *     filter, until the server reads it);
 *   - the pick is admin-only, POST, and needs a word of 3 characters or more.
 * Every call is recorded by the harness (`app.calls`), so a spec can count requests per page.
 */
import type { Candidate } from '../../src/types';
import {
  isInFlightShell,
  matchesCandidateFilters,
  orderCandidates,
  parseCandidateFilters,
  parseCandidateListView,
} from '../../src/components/talent/candidateFilters';
import { matchesCandidateSearch } from '../../src/components/talent/candidateSearch';
import { anyPhoneProgressUnknown, candidateStatusKey } from '../../src/components/talent/status';
import { candidateMatchesJobState, type FilterableRole } from '../../src/lib/mapped-roles';
import { nextNotReviewed, othersNotReviewed, reviewQueueOf } from '../../src/lib/review-queue';
import type { Dataset } from './data';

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

/** Per-test switches for the fake server list. */
export interface ServerListSwitches {
  /** Answer 404 to every server route (the API was switched back). */
  off?: boolean;
  /** Filter keys the server "cannot apply": a request naming one answers 422. */
  unsupported?: string[];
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ok = (json: unknown): Res => ({ status: 200, json });
const NOT_FOUND: Res = { status: 404, json: { error: 'not_found' } };
const invalid = (message: string): Res => ({ status: 400, json: { error: { type: 'validation_error', message } } });

const on = (db: Dataset) => db.me.serverCandidateList === true && serverListOf(db).off !== true;

/** The request's keys: the query string for a GET, the JSON body for a POST. Null for a bad request. */
function paramsOf(req: Req): URLSearchParams | Res {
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
  const keys = (serverListOf(db).unsupported ?? []).filter((key) => params.has(key));
  return keys.length > 0 ? { status: 422, json: { error: 'unsupported_filter', keys } } : null;
}

/** What the page computes from the legacy list, for these keys (the oracle's rules). */
function listOf(db: Dataset, rows: Rows, params: URLSearchParams) {
  const filters = parseCandidateFilters(params);
  const view = parseCandidateListView(params);
  const raw = rows(db, filters.roleId);
  const roleById = new Map<string, FilterableRole>();
  const jobScoped = filters.jobId ? raw.filter((c) => c.ashby_job_id === filters.jobId) : raw;
  const candidates = filters.jobState
    ? jobScoped.filter((c) => candidateMatchesJobState(c, filters.jobState!, true, roleById))
    : jobScoped;
  const review = filters.review ?? null;
  const keepArrivals = filters.arriving || filters.resumeReview.length > 0 || filters.query !== '';
  const visible = candidates.filter((c) => matchesCandidateFilters(c, { ...filters, review }) && matchesCandidateSearch(c, filters.query));
  const ordered = orderCandidates(visible, view, { keepArrivals });
  const reviewBase = candidates.filter((c) => matchesCandidateFilters(c, { ...filters, review: null }) && matchesCandidateSearch(c, filters.query));
  return { filters, view, candidates, jobScoped, roleById, visible, ordered, reviewBase, keepArrivals };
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

function page(db: Dataset, rows: Rows, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  const params = paramsOf(req);
  if (!(params instanceof URLSearchParams)) return params;
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const { view, ordered } = listOf(db, rows, params);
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
  return ok({
    rows: slice,
    page: after ? null : view.page,
    size,
    total: ordered.length,
    total_capped: false,
    has_more: hasMore,
    capped,
    page_limit: Math.floor(2000 / size),
    anchor_missing: missing,
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

function facets(db: Dataset, rows: Rows, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  const params = paramsOf(req);
  if (!(params instanceof URLSearchParams)) return params;
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const { candidates, jobScoped, roleById, visible, reviewBase } = listOf(db, rows, params);
  const arrivals = visible.filter(isInFlightShell);
  const oldest = arrivals.reduce<string | null>((o, c) => (o === null || c.created_at < o ? c.created_at : o), null);
  return ok({
    total: candidates.length,
    status: countBy(candidates, (c) => candidateStatusKey(c)),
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
    visible: visible.length,
    arriving: { count: arrivals.length, oldest_created_at: oldest },
    phone_progress_unknown: anyPhoneProgressUnknown(candidates),
    phone_searchable: candidates.some((c) => Boolean(c.phone_e164)),
    search_capped: false,
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

function reviewNext(db: Dataset, rows: Rows, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  const params = paramsOf(req);
  if (!(params instanceof URLSearchParams)) return params;
  const current = params.get('current');
  if (!current || !UUID.test(current)) return invalid('Query parameter validation failed');
  const refusal = refused(db, params);
  if (refusal) return refusal;
  const { view, visible, reviewBase, keepArrivals } = listOf(db, rows, params);
  // The current one keeps its place even when it no longer matches (just marked): the server reads
  // its keys from the read model. The walk covers the list's not-reviewed rows.
  const placed = orderCandidates(
    reviewBase.filter((c) => c.id === current || visible.includes(c)),
    view,
    { keepArrivals },
  );
  const open = new Set(visible.filter((c) => c.review_state === 'not_reviewed').map((c) => c.id));
  const queue = { ...reviewQueueOf(placed), open: placed.filter((c) => open.has(c.id)).map((c) => c.id) };
  return ok({
    next_id: nextNotReviewed(queue, current),
    others_not_reviewed: othersNotReviewed(queue, current).count,
    search_capped: false,
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

function pick(db: Dataset, rows: Rows, req: Req): Res {
  if (!on(db)) return NOT_FOUND;
  if (req.method !== 'POST') return invalid('Search text travels in a POST body');
  if (db.me.role !== 'admin') return { status: 403, json: { error: 'Insufficient permissions' } };
  const q = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
  if (!q.split(/\s+/).some((word) => Array.from(word).length >= 3)) return invalid('Request validation failed');
  const limit = Number(req.body?.limit ?? 20);
  const found = rows(db, null).filter((c) => matchesCandidateSearch(c, q)).slice(0, limit);
  return ok({ candidates: found.map((c) => ({ id: c.id, name: c.name, role_id: c.role_id, status_key: candidateStatusKey(c) })) });
}

function dashboard(db: Dataset, rows: Rows): Res {
  if (!on(db)) return NOT_FOUND;
  const all = rows(db, null);
  const assessed = all.filter((c) => c.latest_score != null);
  const dist = { advance: 0, hold: 0, reject: 0 };
  for (const c of assessed) if (c.latest_recommendation) dist[c.latest_recommendation] += 1;
  return ok({
    total: all.length,
    arriving: all.filter(isInFlightShell).length,
    status: countBy(all, (c) => candidateStatusKey(c)),
    recommendation_distribution: dist,
    assessed_count: assessed.length,
    // The legacy fake's summary rounds to a whole number; the same here, so both modes read alike.
    average_score: assessed.length ? Math.round(assessed.reduce((s, c) => s + (c.latest_score ?? 0), 0) / assessed.length) : null,
    recent: all.slice(0, 5),
    facts_as_of: NOW(),
    pending_refresh: 0,
  });
}

type Handler = (req: { method: string; query: URLSearchParams; body: Record<string, unknown> | null }, db: Dataset) => Res;

/** The fake routes, given the legacy list's rows (api-router.ts's `GET /api/candidates`). */
export function candidateListServerRoutes(rows: Rows): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/candidates/page', (req, db) => page(db, rows, req)],
    ['POST', '/api/candidates/page', (req, db) => page(db, rows, req)],
    ['GET', '/api/candidates/facets', (req, db) => facets(db, rows, req)],
    ['POST', '/api/candidates/facets', (req, db) => facets(db, rows, req)],
    ['GET', '/api/candidates/review-next', (req, db) => reviewNext(db, rows, req)],
    ['POST', '/api/candidates/review-next', (req, db) => reviewNext(db, rows, req)],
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
  if (typeof viewSize !== 'number') return ok({ available: false, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false });
  const open = answer.rounds.filter((round) => round.review_mark == null).map((round) => round.id);
  const beyond = Math.max(0, viewSize - order.length);
  const queue = { order, open, ...(beyond > 0 ? { beyond } : {}) };
  const others = othersNotReviewed(queue, current);
  return ok({ available: true, next_id: nextNotReviewed(queue, current), others_not_reviewed: others.count, at_least: others.atLeast, beyond: beyond > 0 });
}
