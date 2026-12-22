/**
 * lib/candidate-list-read.ts — the server-side Candidates list reads (M045 S10): one database round
 * trip per answer, a shared read repair when the read model is behind, and the readiness guard.
 *
 * Each read is ONE call of a 0191 function (candidate_list_page, _facets, _review_next, _pick,
 * candidate_dashboard_summary), which answers the rows or counts, `pending_refresh` (how many candidates
 * in the caller's scope hold a dirty mark, counted up to 1,000) and, for this module only,
 * `repair_claimable` (a mark a read repair could claim exists). When nothing is claimable the answer goes
 * out as it is: one round trip, even while the background refresher is working through marks it holds.
 *
 * READ REPAIR (design 3m), ONE PER SCOPE PER PROCESS. When marks are claimable, the read joins the repair
 * of its scope (every candidate for a staff role, their own for an owner-limited caller, who joins a running
 * all-candidates repair rather than start one), or starts it: passes of the read model's own refresher
 * (refreshOnce, batches of 50) until nothing is claimed, for at most REPAIR_SESSION_MAX_MS. The read
 * waits for it at most LIST_READ_REPAIR_MS (150 ms), then answers; if the repair refreshed anything
 * while it waited, it reads once more. A repair that outlives one read's budget is the one the next
 * reads join: page and facets fired together, or ten reads at once, run one repair, never ten.
 *
 * READINESS. `candidateListReady()` asks candidate_list_readiness at most once a minute per process (a
 * failed check, or the function missing, is "not ready", kept 15 seconds): every facts row of the current
 * facts version, and no candidate without a facts row but a fresh, marked arrival. Until it says ready
 * the routes answer 404 and /api/me says nothing, so the web keeps the legacy list.
 *
 * Rows leave in the legacy list's shape and key order (routes/candidates.ts LIST_CANDIDATE_COLUMNS,
 * then the enrichment fields), so the table renders them unchanged. The SQL already withholds the
 * phone number from everyone but admins and the phone reason from viewers; both are withheld here a
 * second time, by the legacy list's own functions, so no change to one layer alone can leak them.
 *
 * Never rejects. Outcomes: `ok`; `missing` (a 0191 function is not there: the route answers 404, so the
 * web falls back); `invalid` (the database refused a value as out of bounds, SQLSTATE 22023: 400);
 * `failed` (anything else: 503). No error text, id or value is logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from './logger.js';
import { redactCandidatePhone } from './candidate-phone.js';
import { factsVersion, loadCandidateFactsConfig, type CandidateFactsConfig } from './candidate-facts/config.js';
import { createCandidateFactsStore, type CandidateFactsStore } from './candidate-facts/store.js';
import { refreshOnce, type PassOutcome } from './candidate-facts/refresher.js';
import {
  buildCandidateListQuery,
  LIST_OFFSET_CAP,
  NO_CANDIDATE_FILTERS,
  type CandidateListFilters,
  type CandidateListPrincipal,
  type CandidateListView,
} from './candidate-list-query.js';
import { isTaDecision, isTaDecisionEnabled, TA_DECISIONS } from './candidate-ta-decision.js';
import { CANDIDATE_GROUP_ORDER, isCandidateGroup, type CandidateGroup } from './candidate-facts/candidate-group.js';
import { isLeadLane } from './candidate-lead-lane.js';
import { isTaPriorityServed } from './candidate-list-query.js';
import { isBand } from './ta-priority/banding.js';
import { taPriorityDbReady } from './ta-priority/rpc.js';
import { ownerFilterOf } from './rbac.js';

const logger = createLogger('candidates');

/** The legacy list row's keys, in its order. */
export const LIST_ROW_KEYS = [
  'id', 'name', 'email', 'phone_e164', 'phone_valid', 'skills', 'experience_years', 'status', 'role_id',
  'created_at', 'latest_recommendation', 'latest_score', 'resume_review', 'intake_type', 'ashby_job_status',
  'ashby_job_id', 'dial_count', 'phone_state', 'phone_state_reason', 'last_dialed_at', 'review_state',
  'reviewed_at', 'reviewed_by', 'rubric', 'ta_decision', 'group', 'group_sub', 'scorecard_at', 'lead_lane',
  'ta_priority',
] as const;

export type ListRow = Record<(typeof LIST_ROW_KEYS)[number], unknown>;

type Json = Record<string, unknown>;

interface RpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/** How long one repair keeps passing over claimable marks before it stops (the next read starts another). */
export const REPAIR_SESSION_MAX_MS = 5_000;

export type RefreshPass = (opts: { limit: number; ownerId: string | null }) => Promise<PassOutcome>;

export interface CandidateListReaderDeps {
  client: RpcClient;
  store?: CandidateFactsStore;
  config?: () => CandidateFactsConfig;
  version?: () => number;
  /** One refresher pass (test seam; the read model's refreshOnce in production). */
  refresh?: RefreshPass;
}

export type ReadResult<T> =
  | { kind: 'ok'; body: T }
  | { kind: 'missing' }
  | { kind: 'invalid' }
  /** A filter this database cannot apply (`lead` before 0218, `bucket` before 0227): the route answers 422, the web goes legacy. */
  | { kind: 'unsupported'; keys: string[] }
  | { kind: 'failed' };

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? 0) || 0);

/** A 0191 function that is not there (PostgREST's "no such function", or Postgres's undefined function). */
const MISSING_CODES = new Set(['PGRST202', '42883']);
/** A value the database refused as out of its bounds (the functions raise 22023). */
const INVALID_CODES = new Set(['22023', '22P02']);

/**
 * One row in the legacy key order, with the role's redactions applied once more.
 *
 * Every server row carries `rubric` (0194), as the legacy list does when its ratings read succeeds:
 * the ratings object, or null (not a four-level scorecard, or a decision-use block). Never absent: on
 * the web an absent field means "ratings unavailable". Only LIST_ROW_KEYS are copied, so a field the
 * SQL might add is dropped here.
 *
 * `ta_decision` (0198) follows the legacy list's on-or-none contract: on every row while
 * CANDIDATE_TA_DECISION is on (accepted / rejected / pending, or null), and OFF every row while it is off
 * (the SQL always answers the column; on the web an absent field hides the TA group).
 *
 * `group`, `group_sub` and `scorecard_at` (0207) are on every row, as on the legacy list: the group (one of
 * the eight, the viewer's for a viewer), its Disconnected sub-status (null otherwise) and the scorecard date.
 * A group outside the eight (a row the refresher has not rebuilt cannot be served: readiness waits for every
 * row) is sent as null, never as a made-up group.
 *
 * `ta_priority` (0244, M058) is on-or-none like `ta_decision`: on every row while TA_PRIORITY_ENABLED is on and
 * CANDIDATE_TA_DECISION is not off (high / medium / low only beside a TA-pending decision, else null), and off
 * every row otherwise. The SQL already nulls it unless the decision is pending and no decision-use block applies;
 * the pending check is repeated here. A database before 0244 answers no such field: null on every row.
 */
export function shapeListRow(raw: Json, role: CandidateListPrincipal['appRole']): ListRow {
  const taOn = isTaDecisionEnabled();
  const priorityOn = isTaPriorityServed();
  const ordered: Json = {};
  for (const key of LIST_ROW_KEYS) {
    if (key === 'ta_decision') {
      if (taOn) ordered[key] = isTaDecision(raw[key]) ? raw[key] : null;
      continue;
    }
    if (key === 'ta_priority') {
      if (priorityOn) ordered[key] = isBand(raw[key]) && raw.ta_decision === 'pending' ? raw[key] : null;
      continue;
    }
    if (key === 'group') {
      ordered[key] = isCandidateGroup(raw[key]) ? raw[key] : null;
      continue;
    }
    if (key === 'group_sub') {
      ordered[key] = raw.group === 'disconnected' && typeof raw[key] === 'string' ? raw[key] : null;
      continue;
    }
    // 0218: warm | cold, else null (no lane, or a database before 0218).
    if (key === 'lead_lane') {
      ordered[key] = isLeadLane(raw[key]) ? raw[key] : null;
      continue;
    }
    ordered[key] = raw[key] ?? null;
  }
  const row = redactCandidatePhone(ordered, role);
  if (role !== 'admin' && role !== 'interviewer') row.phone_state_reason = null;
  return row as ListRow;
}

/** The facets' Rubric group (0194): the shape the SQL answers, or null. */
export interface RubricGroupAnswer {
  role_id: string;
  rated_total: number;
  earlier_version: number;
  metrics: Array<{ key: string; counts: [number, number, number, number] }>;
}

/** The group when the request skipped it (`rubric_group=0`): the agent only. */
export interface RubricGroupSkipped {
  role_id: string;
  skipped: true;
}

function rubricGroupOf(value: unknown): RubricGroupAnswer | RubricGroupSkipped | null {
  if (!isRecord(value) || typeof value.role_id !== 'string') return null;
  if (value.skipped === true) return { role_id: value.role_id, skipped: true };
  return {
    role_id: value.role_id,
    rated_total: count(value.rated_total),
    earlier_version: count(value.earlier_version),
    metrics: (Array.isArray(value.metrics) ? value.metrics : []).filter(isRecord)
      .filter((m) => typeof m.key === 'string')
      .map((m) => {
        const c = Array.isArray(m.counts) ? m.counts : [];
        return { key: String(m.key), counts: [count(c[0]), count(c[1]), count(c[2]), count(c[3])] as [number, number, number, number] };
      }),
  };
}

/** The facets' TA group (0198): per recommendation, the three decisions and `untracked`, every count present. */
export type TaGroupAnswer = Record<'advance' | 'hold' | 'reject', Record<'accepted' | 'rejected' | 'pending' | 'untracked', number>>;

function taGroupOf(value: unknown): TaGroupAnswer {
  const group = isRecord(value) ? value : {};
  const one = (rec: unknown) => {
    const r = isRecord(rec) ? rec : {};
    const out = { accepted: 0, rejected: 0, pending: 0, untracked: count(r.untracked) };
    for (const d of TA_DECISIONS) out[d] = count(r[d]);
    return out;
  };
  return { advance: one(group.advance), hold: one(group.hold), reject: one(group.reject) };
}

/**
 * The facets' candidate groups (0207): every one of the eight (zeros included), the Disconnected
 * sub-statuses, their total and the rows not yet given a group (0 once every row is rebuilt).
 */
export interface GroupCountsAnswer {
  group: Record<CandidateGroup, number>;
  group_sub: Record<string, number>;
  group_total: number;
  group_pending: number;
}

function groupCountsOf(data: Json): GroupCountsAnswer {
  const raw = isRecord(data.group) ? data.group : {};
  const group = Object.fromEntries(CANDIDATE_GROUP_ORDER.map((g) => [g, count(raw[g])])) as Record<CandidateGroup, number>;
  return {
    group,
    group_sub: counts(data.group_sub),
    group_total: count(data.group_total),
    group_pending: count(data.group_pending),
  };
}

function rowsOf(value: unknown, role: CandidateListPrincipal['appRole']): ListRow[] {
  return (Array.isArray(value) ? value : []).filter(isRecord).map((row) => shapeListRow(row, role));
}

export interface ListPageAnswer {
  rows: ListRow[];
  /** The page number asked for; null for a keyset page (after / before). */
  page: number | null;
  size: number;
  /** Null only for a page number past row 2,000, answered without reading anything. */
  total: number | null;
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
  /** The current candidate is itself one of the list's not-reviewed ones (false when unseen, as when absent). */
  current_open: boolean;
  search_capped: boolean;
  facts_as_of: string | null;
  pending_refresh: number;
}

export interface PickAnswer {
  /**
   * Each candidate with what the booking panel's status line reads (candidateDisplayStatus: status,
   * phone_state, phone_state_reason, dial_count), so it says "<status> (dialed N)" as on the legacy list.
   */
  candidates: Array<{
    id: string;
    name: string | null;
    role_id: string | null;
    status_key: string | null;
    status: string | null;
    phone_state: string | null;
    phone_state_reason: string | null;
    dial_count: number | null;
  }>;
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
  recent: ListRow[];
  facts_as_of: string | null;
  pending_refresh: number;
}

function counts(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (isRecord(value)) for (const [k, v] of Object.entries(value)) out[k] = count(v);
  return out;
}

// ── The shared repair (module state: one per scope per process) ─────────────────────────────────

interface RepairSlot {
  /** Candidates refreshed by this repair so far. */
  refreshed: number;
  done: Promise<void>;
}

const repairs = new Map<string, RepairSlot>();
let repairsStarted = 0;

/** Tests: forget every running repair, and how many were started. */
export function resetCandidateListRepairs(): void {
  repairs.clear();
  repairsStarted = 0;
}

/** Tests: how many repairs this process has started. */
export function candidateListRepairsStarted(): number {
  return repairsStarted;
}

function joinRepair(ownerId: string | null, refresh: RefreshPass, batchSize: number, now: () => number = Date.now): RepairSlot {
  // A repair of every candidate covers an interviewer's too: join it rather than start one.
  const running = repairs.get('*') ?? repairs.get(ownerId ?? '*');
  if (running) return running;
  const key = ownerId ?? '*';
  const slot: RepairSlot = { refreshed: 0, done: Promise.resolve() };
  repairsStarted += 1;
  repairs.set(key, slot);
  slot.done = (async () => {
    const started = now();
    try {
      while (now() - started < REPAIR_SESSION_MAX_MS) {
        const outcome = await refresh({ limit: batchSize, ownerId });
        slot.refreshed += Math.max(0, outcome.claimed - outcome.failedCandidates);
        if (outcome.claimed === 0 || outcome.failed) break;
      }
    } catch {
      // refreshOnce never rejects; a seam that does ends the repair.
    } finally {
      if (repairs.get(key) === slot) repairs.delete(key);
    }
  })();
  return slot;
}

// ── Readiness (module state: one cached answer per process) ──────────────────────────────────────

export const READINESS_TTL_MS = 60_000;
export const READINESS_FAILED_TTL_MS = 15_000;

let readiness: { ready: boolean; until: number } | null = null;
let readinessInFlight: Promise<boolean> | null = null;

/** Tests: forget the cached readiness. */
export function resetCandidateListReadiness(): void {
  readiness = null;
  readinessInFlight = null;
}

/**
 * Whether the read model can answer, asked of the database at most once a minute per process. Never
 * rejects: a failed or missing check is "not ready".
 */
export async function candidateListReady(
  client: RpcClient,
  opts: { now?: () => number; version?: () => number } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  if (readiness && now() < readiness.until) return readiness.ready;
  if (readinessInFlight) return readinessInFlight;
  readinessInFlight = (async () => {
    let ready = false;
    try {
      const { data, error } = await client.rpc('candidate_list_readiness', { p_version: (opts.version ?? (() => factsVersion()))() });
      ready = !error && isRecord(data) && data.other_version === false && data.missing === false;
      if (error) logger.warn('db_error', { error_category: 'candidate_list_read', error_type: 'readiness_failed' });
    } catch {
      ready = false;
    }
    readiness = { ready, until: now() + (ready ? READINESS_TTL_MS : READINESS_FAILED_TTL_MS) };
    readinessInFlight = null;
    return ready;
  })();
  return readinessInFlight;
}

// ── The reader ───────────────────────────────────────────────────────────────────────────────────

export function createCandidateListReader(deps: CandidateListReaderDeps) {
  const config = deps.config ?? loadCandidateFactsConfig;
  const version = deps.version ?? (() => factsVersion());
  let store = deps.store;
  const storeOf = (): CandidateFactsStore => {
    store ??= createCandidateFactsStore(deps.client as unknown as SupabaseClient);
    return store;
  };
  const refresh: RefreshPass = deps.refresh ?? ((opts) =>
    refreshOnce({ store: storeOf(), version, leaseSeconds: config().leaseSeconds }, opts));

  const call = async (name: string, args: Record<string, unknown>): Promise<ReadResult<Json>> => {
    try {
      const { data, error } = await deps.client.rpc(name, args);
      if (error) {
        const code = String((error as { code?: unknown }).code ?? '');
        if (MISSING_CODES.has(code)) return { kind: 'missing' };
        if (INVALID_CODES.has(code)) return { kind: 'invalid' };
        logger.warn('db_error', { error_category: 'candidate_list_read', error_type: name });
        return { kind: 'failed' };
      }
      if (!isRecord(data)) {
        logger.warn('db_error', { error_category: 'candidate_list_read', error_type: name });
        return { kind: 'failed' };
      }
      return { kind: 'ok', body: data };
    } catch {
      logger.warn('db_error', { error_category: 'candidate_list_read', error_type: name });
      return { kind: 'failed' };
    }
  };

  /** The read, after joining the scope's repair when a claimable mark exists. */
  const read = async (name: string, args: Record<string, unknown>, ownerId: string | null): Promise<ReadResult<Json>> => {
    const first = await call(name, args);
    if (first.kind !== 'ok') return first;
    const cfg = config();
    if (first.body.repair_claimable !== true || cfg.readRepairMs <= 0) return first;
    const slot = joinRepair(ownerId, refresh, cfg.readRepairBatchSize);
    const before = slot.refreshed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      slot.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, cfg.readRepairMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (slot.refreshed > before) {
      const second = await call(name, args);
      if (second.kind === 'ok') return second;
    }
    return first;
  };

  const ownerOf = (p: CandidateListPrincipal): string | null => ownerFilterOf(p);
  const map = <T>(r: ReadResult<Json>, f: (body: Json) => T): ReadResult<T> =>
    (r.kind === 'ok' ? { kind: 'ok', body: f(r.body) } : r);
  /**
   * 0244: a review priority filter on a database without migration 0244 would be ignored by its SQL (a wider
   * list). Asked before any read (taPriorityDbReady, cached a minute): not ready is 422 naming `priority`.
   */
  const priorityGate = async (filters: CandidateListFilters): Promise<ReadResult<never> | null> =>
    (filters.taPriorities && filters.taPriorities.length > 0 && !(await taPriorityDbReady(deps.client))
      ? { kind: 'unsupported', keys: ['priority'] }
      : null);
  /**
   * A filter a database before its migration would ignore: a lane before 0218 (its answer lacks `lead_ready`) or a bucket
   * before 0227 (no `bucket_ready`). Never a wider list: the route answers 422 naming the key, and the web goes legacy.
   */
  const laneGate = (filters: CandidateListFilters, r: ReadResult<Json>): ReadResult<Json> => {
    if (r.kind !== 'ok') return r;
    const keys = [
      ...(filters.lead && r.body.lead_ready !== true ? ['lead'] : []),
      ...(filters.bucket && r.body.bucket_ready !== true ? ['bucket'] : []),
    ];
    return keys.length > 0 ? { kind: 'unsupported', keys } : r;
  };
  const asOf = (v: unknown): string | null => (typeof v === 'string' ? v : null);

  return {
    async page(
      principal: CandidateListPrincipal,
      filters: CandidateListFilters,
      view: CandidateListView,
      anchor: { after?: string | null; before?: string | null } = {},
    ): Promise<ReadResult<ListPageAnswer>> {
      const keyset = Boolean(anchor.after || anchor.before);
      const pageLimit = Math.floor(LIST_OFFSET_CAP / view.size);
      const offset = (view.page - 1) * view.size;
      if (!keyset && !(offset < LIST_OFFSET_CAP)) {
        // A page number past row 2,000 (design 3m): answered without reading anything.
        return {
          kind: 'ok',
          body: {
            rows: [], page: view.page, size: view.size, total: null, total_capped: false, has_more: false,
            capped: true, page_limit: pageLimit, anchor_missing: false, facts_as_of: null, pending_refresh: 0,
          },
        };
      }
      const blocked = await priorityGate(filters);
      if (blocked) return blocked;
      const r = laneGate(filters, await read('candidate_list_page', {
        p_query: buildCandidateListQuery(principal, filters, view),
        p_limit: view.size,
        p_offset: keyset ? 0 : offset,
        p_after: anchor.after ?? null,
        p_before: anchor.before ?? null,
      }, ownerOf(principal)));
      return map(r, (data) => ({
        rows: rowsOf(data.rows, principal.appRole),
        page: keyset ? null : view.page,
        size: view.size,
        total: count(data.total),
        total_capped: data.total_capped === true,
        has_more: data.has_more === true,
        capped: data.capped === true,
        page_limit: pageLimit,
        anchor_missing: data.anchor_missing === true,
        facts_as_of: asOf(data.facts_as_of),
        pending_refresh: count(data.pending_refresh),
      }));
    },

    async facets(
      principal: CandidateListPrincipal,
      filters: CandidateListFilters,
      view: CandidateListView,
      opts: { rubricGroup?: boolean } = {},
    ): Promise<ReadResult<Json>> {
      const blocked = await priorityGate(filters);
      if (blocked) return blocked;
      const r = laneGate(filters, await read('candidate_list_facets', {
        p_query: { ...buildCandidateListQuery(principal, filters, view), rubric_group: opts.rubricGroup ?? true },
      }, ownerOf(principal)));
      return map(r, (data) => {
        const review = isRecord(data.review) ? data.review : {};
        const jobs = isRecord(data.job_state) ? data.job_state : {};
        const arriving = isRecord(data.arriving) ? data.arriving : {};
        const lead = isRecord(data.lead) ? data.lead : null;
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
          arriving: { count: count(arriving.count), oldest_created_at: asOf(arriving.oldest_created_at) },
          phone_progress_unknown: data.phone_progress_unknown === true,
          phone_searchable: data.phone_searchable === true,
          rubric: rubricGroupOf(data.rubric),
          // TA decision (0198): only while the switch is on (the SQL always answers it).
          ...(isTaDecisionEnabled() ? { ta_decision: taGroupOf(data.ta_decision) } : {}),
          // Candidate groups (0207): over the view with every filter but the group and the status.
          ...groupCountsOf(data),
          // Lead lanes (0218): over the view with every filter but the lane; absent before 0218 (the web hides it).
          ...(lead ? { lead: { all: count(lead.all), warm: count(lead.warm), cold: count(lead.cold) } } : {}),
          search_capped: data.search_capped === true,
          facts_as_of: asOf(data.facts_as_of),
          pending_refresh: count(data.pending_refresh),
        };
      });
    },

    async reviewNext(
      principal: CandidateListPrincipal,
      filters: CandidateListFilters,
      view: CandidateListView,
      current: string,
    ): Promise<ReadResult<ReviewNextAnswer>> {
      const blocked = await priorityGate(filters);
      if (blocked) return blocked;
      const r = laneGate(filters, await read('candidate_list_review_next', {
        p_query: buildCandidateListQuery(principal, filters, view),
        p_current: current,
      }, ownerOf(principal)));
      return map(r, (data) => ({
        next_id: typeof data.next_id === 'string' ? data.next_id : null,
        others_not_reviewed: count(data.others_not_reviewed),
        current_open: data.current_open === true,
        search_capped: data.search_capped === true,
        facts_as_of: asOf(data.facts_as_of),
        pending_refresh: count(data.pending_refresh),
      }));
    },

    async pick(principal: CandidateListPrincipal, query: string, limit: number): Promise<ReadResult<PickAnswer>> {
      const r = await call('candidate_list_pick', {
        p_query: buildCandidateListQuery(principal, { ...NO_CANDIDATE_FILTERS, query }, { sort: null, dir: 'desc' }),
        p_limit: limit,
      });
      return map(r, (data) => ({
        candidates: (Array.isArray(data.candidates) ? data.candidates : []).filter(isRecord).map((row) => ({
          id: String(row.id),
          name: typeof row.name === 'string' ? row.name : null,
          role_id: typeof row.role_id === 'string' ? row.role_id : null,
          status_key: typeof row.status_key === 'string' ? row.status_key : null,
          status: typeof row.status === 'string' ? row.status : null,
          phone_state: typeof row.phone_state === 'string' ? row.phone_state : null,
          // The list's rule (staff only); the pick refuses a viewer, so this is belt and braces.
          phone_state_reason: (principal.appRole === 'admin' || principal.appRole === 'interviewer') && typeof row.phone_state_reason === 'string'
            ? row.phone_state_reason : null,
          dial_count: typeof row.dial_count === 'number' && Number.isInteger(row.dial_count) && row.dial_count >= 0 ? row.dial_count : null,
        })),
      }));
    },

    async dashboard(principal: CandidateListPrincipal, now: Date = new Date()): Promise<ReadResult<DashboardSummaryAnswer>> {
      const r = await read('candidate_dashboard_summary', {
        // `today`: the last UTC day of the added-per-day window (the Dashboard's countPerDay).
        p_query: { ...buildCandidateListQuery(principal, NO_CANDIDATE_FILTERS, { sort: null, dir: 'desc' }), today: now.toISOString().slice(0, 10) },
      }, ownerOf(principal));
      return map(r, (data) => {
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
          added_per_day: (Array.isArray(data.added_per_day) ? data.added_per_day : []).filter(isRecord)
            .map((d) => ({ day: String(d.day), count: count(d.count) })),
          phone_progress_unknown: data.phone_progress_unknown === true,
          recent: rowsOf(data.recent, principal.appRole),
          facts_as_of: asOf(data.facts_as_of),
          pending_refresh: count(data.pending_refresh),
        };
      });
    },
  };
}

export type CandidateListReader = ReturnType<typeof createCandidateListReader>;
