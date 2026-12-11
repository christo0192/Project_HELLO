/**
 * lib/candidate-list-read.ts — the server-side Candidates list reads (M045 S10): one database round
 * trip per answer, read repair first when the read model is behind.
 *
 * Each read is ONE call of a 0187 function (candidate_list_page, _facets, _review_next, _pick,
 * candidate_dashboard_summary), which answers the rows or counts AND `pending_refresh`, the number of
 * candidates in the caller's scope whose facts are marked dirty. When that is 0 (the steady state) the
 * answer goes out as it is: one round trip. When it is not, the read repairs (design 3m): it refreshes
 * dirty rows with the read model's own refresher for at most LIST_READ_REPAIR_MS (150 ms), in batches
 * of 50, scoped to the interviewer's own candidates, and if anything was refreshed reads once more. A
 * row still dirty after the budget is answered with its last known facts (never hidden), and the
 * answer says how many are pending. The pick reads `candidates` itself and does not repair.
 *
 * Rows leave in the legacy list's shape and key order (routes/candidates.ts LIST_CANDIDATE_COLUMNS,
 * then the enrichment fields), so the table renders them unchanged. The SQL already withholds the
 * phone number from everyone but admins and the phone reason from viewers; both are withheld here a
 * second time, by the legacy list's own functions, so no change to one layer alone can leak them.
 *
 * Never rejects. A failed read answers null; the route answers 503, as the legacy list does when its
 * enrichment cannot be read. No error text, id or value is logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from './logger.js';
import { redactCandidatePhone } from './candidate-phone.js';
import { factsVersion, loadCandidateFactsConfig, type CandidateFactsConfig } from './candidate-facts/config.js';
import { createCandidateFactsStore, type CandidateFactsStore } from './candidate-facts/store.js';
import { repairDirty, type RepairOutcome } from './candidate-facts/refresher.js';
import {
  buildCandidateListQuery,
  NO_CANDIDATE_FILTERS,
  type CandidateListFilters,
  type CandidateListPrincipal,
  type CandidateListView,
} from './candidate-list-query.js';

const logger = createLogger('candidates');

/** The legacy list row's keys, in its order. */
export const LIST_ROW_KEYS = [
  'id', 'name', 'email', 'phone_e164', 'phone_valid', 'skills', 'experience_years', 'status', 'role_id',
  'created_at', 'latest_recommendation', 'latest_score', 'resume_review', 'intake_type', 'ashby_job_status',
  'ashby_job_id', 'dial_count', 'phone_state', 'phone_state_reason', 'last_dialed_at', 'review_state',
  'reviewed_at', 'reviewed_by',
] as const;

export type ListRow = Record<(typeof LIST_ROW_KEYS)[number], unknown>;

type Json = Record<string, unknown>;

interface RpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface CandidateListReaderDeps {
  client: RpcClient;
  store?: CandidateFactsStore;
  config?: () => CandidateFactsConfig;
  version?: () => number;
  repair?: typeof repairDirty;
}

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? 0) || 0);

/** One row in the legacy key order, with the role's redactions applied once more. */
export function shapeListRow(raw: Json, role: CandidateListPrincipal['appRole']): ListRow {
  const ordered: Json = {};
  for (const key of LIST_ROW_KEYS) ordered[key] = raw[key] ?? null;
  const row = redactCandidatePhone(ordered, role);
  if (role !== 'admin' && role !== 'interviewer') row.phone_state_reason = null;
  return row as ListRow;
}

function rowsOf(value: unknown, role: CandidateListPrincipal['appRole']): ListRow[] {
  return (Array.isArray(value) ? value : []).filter(isRecord).map((row) => shapeListRow(row, role));
}

export interface ListPageAnswer {
  rows: ListRow[];
  /** The page number asked for; null for a keyset page (after / before). */
  page: number | null;
  size: number;
  total: number;
  /** A search matched more than 50,000 rows: `total` is that bound. */
  total_capped: boolean;
  /** Another page follows (or, for `before`, precedes). */
  has_more: boolean;
  /** The page number reaches past row 2,000: no rows; continue with `after` from the last row read. */
  capped: boolean;
  /** The highest page number this size can open. */
  page_limit: number;
  /** `after` / `before` named a candidate this caller cannot see (deleted, or never theirs). */
  anchor_missing: boolean;
  facts_as_of: string | null;
  pending_refresh: number;
}

export interface ReviewNextAnswer {
  next_id: string | null;
  others_not_reviewed: number;
  search_capped: boolean;
  facts_as_of: string | null;
  pending_refresh: number;
}

export interface PickAnswer {
  candidates: Array<{ id: string; name: string | null; role_id: string | null; status_key: string | null }>;
}

export interface DashboardSummaryAnswer {
  total: number;
  arriving: number;
  status: Record<string, number>;
  recommendation_distribution: { advance: number; hold: number; reject: number };
  assessed_count: number;
  average_score: number | null;
  recent: ListRow[];
  facts_as_of: string | null;
  pending_refresh: number;
}

function counts(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (isRecord(value)) for (const [k, v] of Object.entries(value)) out[k] = count(v);
  return out;
}

export function createCandidateListReader(deps: CandidateListReaderDeps) {
  const config = deps.config ?? loadCandidateFactsConfig;
  const version = deps.version ?? (() => factsVersion());
  const repair = deps.repair ?? repairDirty;
  let store = deps.store;
  const storeOf = (): CandidateFactsStore => {
    store ??= createCandidateFactsStore(deps.client as unknown as SupabaseClient);
    return store;
  };

  const call = async (name: string, args: Record<string, unknown>): Promise<Json | null> => {
    try {
      const { data, error } = await deps.client.rpc(name, args);
      if (error || !isRecord(data)) {
        logger.warn('db_error', { error_category: 'candidate_list_read', error_type: name });
        return null;
      }
      return data;
    } catch {
      logger.warn('db_error', { error_category: 'candidate_list_read', error_type: name });
      return null;
    }
  };

  /** The read, after a bounded read repair when the answer says rows in scope are dirty. */
  const read = async (name: string, args: Record<string, unknown>, ownerId: string | null): Promise<Json | null> => {
    const first = await call(name, args);
    if (!first) return null;
    const cfg = config();
    if (count(first.pending_refresh) === 0 || cfg.readRepairMs <= 0) return first;
    let outcome: RepairOutcome;
    try {
      outcome = await repair(
        { store: storeOf(), version, leaseSeconds: cfg.leaseSeconds },
        { budgetMs: cfg.readRepairMs, batchSize: cfg.readRepairBatchSize, ownerId },
      );
    } catch {
      return first;
    }
    if (outcome.refreshed > 0) {
      const second = await call(name, args);
      if (second) return second;
    }
    return outcome.pending === null ? first : { ...first, pending_refresh: outcome.pending };
  };

  const ownerOf = (p: CandidateListPrincipal): string | null => (p.appRole === 'interviewer' ? p.id : null);

  return {
    async page(
      principal: CandidateListPrincipal,
      filters: CandidateListFilters,
      view: CandidateListView,
      anchor: { after?: string | null; before?: string | null } = {},
    ): Promise<ListPageAnswer | null> {
      const keyset = Boolean(anchor.after || anchor.before);
      const data = await read('candidate_list_page', {
        p_query: buildCandidateListQuery(principal, filters, view),
        p_limit: view.size,
        p_offset: keyset ? 0 : (view.page - 1) * view.size,
        p_after: anchor.after ?? null,
        p_before: anchor.before ?? null,
      }, ownerOf(principal));
      if (!data) return null;
      return {
        rows: rowsOf(data.rows, principal.appRole),
        page: keyset ? null : view.page,
        size: view.size,
        total: count(data.total),
        total_capped: data.total_capped === true,
        has_more: data.has_more === true,
        capped: data.capped === true,
        page_limit: Math.floor(2000 / view.size),
        anchor_missing: data.anchor_missing === true,
        facts_as_of: typeof data.facts_as_of === 'string' ? data.facts_as_of : null,
        pending_refresh: count(data.pending_refresh),
      };
    },

    async facets(principal: CandidateListPrincipal, filters: CandidateListFilters, view: CandidateListView): Promise<Json | null> {
      const data = await read('candidate_list_facets', { p_query: buildCandidateListQuery(principal, filters, view) }, ownerOf(principal));
      if (!data) return null;
      const review = isRecord(data.review) ? data.review : {};
      const jobs = isRecord(data.job_state) ? data.job_state : {};
      const arriving = isRecord(data.arriving) ? data.arriving : {};
      return {
        total: count(data.total),
        status: counts(data.status),
        recommendation: counts(data.recommendation),
        resume_review: counts(data.resume_review),
        intake_type: counts(data.intake_type),
        assessed_total: count(data.assessed_total),
        assessed: count(data.assessed),
        job_state: { all: count(jobs.all), active: count(jobs.active), paused: count(jobs.paused) },
        review: { all: count(review.all), not_reviewed: count(review.not_reviewed), reviewed: count(review.reviewed) },
        visible: count(data.visible),
        arriving: {
          count: count(arriving.count),
          oldest_created_at: typeof arriving.oldest_created_at === 'string' ? arriving.oldest_created_at : null,
        },
        phone_progress_unknown: data.phone_progress_unknown === true,
        phone_searchable: data.phone_searchable === true,
        search_capped: data.search_capped === true,
        facts_as_of: typeof data.facts_as_of === 'string' ? data.facts_as_of : null,
        pending_refresh: count(data.pending_refresh),
      };
    },

    async reviewNext(
      principal: CandidateListPrincipal,
      filters: CandidateListFilters,
      view: CandidateListView,
      current: string,
    ): Promise<ReviewNextAnswer | null> {
      const data = await read('candidate_list_review_next', {
        p_query: buildCandidateListQuery(principal, filters, view),
        p_current: current,
      }, ownerOf(principal));
      if (!data) return null;
      return {
        next_id: typeof data.next_id === 'string' ? data.next_id : null,
        others_not_reviewed: count(data.others_not_reviewed),
        search_capped: data.search_capped === true,
        facts_as_of: typeof data.facts_as_of === 'string' ? data.facts_as_of : null,
        pending_refresh: count(data.pending_refresh),
      };
    },

    async pick(principal: CandidateListPrincipal, query: string, limit: number): Promise<PickAnswer | null> {
      const data = await call('candidate_list_pick', {
        p_query: buildCandidateListQuery(principal, { ...NO_CANDIDATE_FILTERS, query }, { sort: null, dir: 'desc' }),
        p_limit: limit,
      });
      if (!data) return null;
      const rows = (Array.isArray(data.candidates) ? data.candidates : []).filter(isRecord);
      return {
        candidates: rows.map((r) => ({
          id: String(r.id),
          name: typeof r.name === 'string' ? r.name : null,
          role_id: typeof r.role_id === 'string' ? r.role_id : null,
          status_key: typeof r.status_key === 'string' ? r.status_key : null,
        })),
      };
    },

    async dashboard(principal: CandidateListPrincipal): Promise<DashboardSummaryAnswer | null> {
      const data = await read('candidate_dashboard_summary', {
        p_query: buildCandidateListQuery(principal, NO_CANDIDATE_FILTERS, { sort: null, dir: 'desc' }),
      }, ownerOf(principal));
      if (!data) return null;
      const dist = isRecord(data.recommendation_distribution) ? data.recommendation_distribution : {};
      const assessed = count(data.assessed_count);
      const scoreSum = count(data.score_sum);
      return {
        total: count(data.total),
        arriving: count(data.arriving),
        status: counts(data.status),
        recommendation_distribution: { advance: count(dist.advance), hold: count(dist.hold), reject: count(dist.reject) },
        assessed_count: assessed,
        // /api/candidates/summary's rounding, to one decimal.
        average_score: assessed > 0 ? Math.round((scoreSum / assessed) * 10) / 10 : null,
        recent: rowsOf(data.recent, principal.appRole),
        facts_as_of: typeof data.facts_as_of === 'string' ? data.facts_as_of : null,
        pending_refresh: count(data.pending_refresh),
      };
    },
  };
}

export type CandidateListReader = ReturnType<typeof createCandidateListReader>;
