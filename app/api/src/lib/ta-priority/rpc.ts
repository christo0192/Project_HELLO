/**
 * lib/ta-priority/rpc.ts — the TA priority agent's only way into the database (migration 0244).
 *
 * Three service-role functions, called by name, nothing else (the fence test ta-priority-readers.test.ts
 * holds this folder to `.rpc(` calls of these names):
 *   candidate_ta_priority_inputs(p_ashby_job_ids, p_limit)   the worker's read: latest non-R1 assessment of
 *                                                            each candidate of the allowlisted roles, only the
 *                                                            six criterion scores (no rationale, no quotes);
 *   candidate_ta_priority_store(p_model_version, p_seen, p_rows, p_left)
 *                                                            the worker's ONLY write, into
 *                                                            candidate_ta_priorities and nowhere else;
 *   candidate_ta_priority_bands(p_candidate_ids)             the legacy list's batch read, and the readiness
 *                                                            probe (an empty array).
 * Errors are never logged verbatim (a driver message can carry a URL); callers log a fixed code.
 */
import { chunkIds, mapChunks } from '../id-batches.js';
import { createLogger } from '../logger.js';
import { isBand, isBasis, type Band, type Basis } from './banding.js';

const logger = createLogger('ta-priority-agent');

export interface TaPriorityRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const idOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// ── Inputs ─────────────────────────────────────────────────────────────────────────────────────────

/** The stored row for the same (candidate, assessment), as the input RPC answers it. */
export interface TaPriorityStoredRow {
  band: Band;
  basis: Basis;
  /** The row is frozen: the candidate has already been seen leaving TA pending. */
  left: boolean;
}

export interface TaPriorityInputRow {
  candidate_id: string;
  assessment_id: string;
  session_id: string | null;
  role_id: string;
  scorecard_version_id: string | null;
  scorecard_version_no: number | null;
  source: unknown;
  schema_version: unknown;
  score_scale_max: unknown;
  scoring_status: unknown;
  partial: unknown;
  /** The projected criteria `[{ key, score, evidence_status }]`, or null when not an array. Validated by eligibility. */
  metrics: unknown;
  stored: TaPriorityStoredRow | null;
}

export interface TaPriorityInputs {
  roles: string[];
  truncated: boolean;
  rows: TaPriorityInputRow[];
}

/** The most candidates one pass reads (the RPC answers `truncated` above it, never a partial set). */
export const TA_PRIORITY_INPUT_LIMIT = 20_000;

export class TaPriorityRpcError extends Error {
  constructor(readonly stage: 'inputs' | 'store') {
    super(`ta_priority_${stage}_failed`);
  }
}

function storedOf(value: unknown): TaPriorityStoredRow | null {
  if (!isRecord(value) || !isBand(value.band) || !isBasis(value.band_basis)) return null;
  return { band: value.band, basis: value.band_basis, left: value.left === true };
}

function inputRowOf(value: unknown): TaPriorityInputRow | null {
  if (!isRecord(value)) return null;
  const candidateId = idOf(value.candidate_id);
  const assessmentId = idOf(value.assessment_id);
  const roleId = idOf(value.role_id);
  if (!candidateId || !assessmentId || !roleId) return null;
  const versionNo = value.scorecard_version_no;
  return {
    candidate_id: candidateId,
    assessment_id: assessmentId,
    session_id: idOf(value.session_id),
    role_id: roleId,
    scorecard_version_id: idOf(value.scorecard_version_id),
    scorecard_version_no: typeof versionNo === 'number' && Number.isFinite(versionNo) ? versionNo : null,
    source: value.source,
    schema_version: value.schema_version,
    score_scale_max: value.score_scale_max,
    scoring_status: value.scoring_status,
    partial: value.partial,
    metrics: value.metrics,
    stored: storedOf(value.stored),
  };
}

/** The pass's read. Throws TaPriorityRpcError('inputs') on any error or malformed answer. */
export async function loadTaPriorityInputs(
  client: TaPriorityRpcClient,
  jobIds: readonly string[],
  limit: number = TA_PRIORITY_INPUT_LIMIT,
): Promise<TaPriorityInputs> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await client.rpc('candidate_ta_priority_inputs', { p_ashby_job_ids: [...jobIds], p_limit: limit });
  } catch {
    throw new TaPriorityRpcError('inputs');
  }
  const { data, error } = answer;
  if (error || !isRecord(data) || !Array.isArray(data.rows) || !Array.isArray(data.roles)) throw new TaPriorityRpcError('inputs');
  const rows: TaPriorityInputRow[] = [];
  const seen = new Set<string>();
  for (const raw of data.rows) {
    const row = inputRowOf(raw);
    // One row per candidate, every id present: anything else is not an answer the pass can trust.
    if (!row || seen.has(row.candidate_id)) throw new TaPriorityRpcError('inputs');
    seen.add(row.candidate_id);
    rows.push(row);
  }
  return {
    roles: data.roles.filter((r): r is string => typeof r === 'string'),
    truncated: data.truncated === true,
    rows,
  };
}

// ── Store ──────────────────────────────────────────────────────────────────────────────────────────

/** Most entries in one array of one store call (the function refuses more). */
export const TA_PRIORITY_STORE_MAX = 5000;

export interface TaPrioritySeen {
  candidate_id: string;
  assessment_id: string;
}

export interface TaPriorityRowWrite {
  candidate_id: string;
  assessment_id: string;
  session_id: string | null;
  role_id: string;
  scorecard_version_id: string;
  raw_score: number;
  scored_keys: number;
  band: Band;
  band_basis: Basis;
  percentile: number | null;
  reference_size: number;
}

export type TaPriorityLeftAs = 'accepted' | 'rejected' | 'untracked';

export interface TaPriorityLeft {
  candidate_id: string;
  assessment_id: string;
  left_as: TaPriorityLeftAs;
}

export const STORE_COUNT_KEYS = ['inserted', 'updated', 'unchanged', 'superseded', 'left', 'refused', 'stale'] as const;
export type TaPriorityStoreCounts = Record<(typeof STORE_COUNT_KEYS)[number], number>;

export function emptyStoreCounts(): TaPriorityStoreCounts {
  return { inserted: 0, updated: 0, unchanged: 0, superseded: 0, left: 0, refused: 0, stale: 0 };
}

/** One store call. Throws TaPriorityRpcError('store') on any error or malformed answer. */
export async function storeTaPriorities(
  client: TaPriorityRpcClient,
  modelVersion: string,
  seen: readonly TaPrioritySeen[],
  rows: readonly TaPriorityRowWrite[],
  left: readonly TaPriorityLeft[],
): Promise<TaPriorityStoreCounts> {
  let answer: { data: unknown; error: unknown };
  try {
    answer = await client.rpc('candidate_ta_priority_store', {
      p_model_version: modelVersion,
      p_seen: seen,
      p_rows: rows,
      p_left: left,
    });
  } catch {
    throw new TaPriorityRpcError('store');
  }
  const { data, error } = answer;
  if (error || !isRecord(data)) throw new TaPriorityRpcError('store');
  const out = emptyStoreCounts();
  for (const key of STORE_COUNT_KEYS) {
    const v = data[key];
    out[key] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  }
  return out;
}

// ── The list's read (legacy path) and the readiness probe ─────────────────────────────────────────

export const TA_PRIORITY_READ_BATCH_SIZE = 500;

export interface ListTaPriority {
  assessment_id: string;
  band: Band;
}

/**
 * Each given candidate's current stored band with the assessment it was banded on (absent: none). Null when
 * the read could not be completed: the legacy list then leaves `ta_priority` off every row.
 */
export async function loadListTaPriorities(
  client: TaPriorityRpcClient,
  candidateIds: readonly string[],
): Promise<Map<string, ListTaPriority> | null> {
  const ids = [...new Set(candidateIds.filter((id) => typeof id === 'string' && id !== ''))];
  const out = new Map<string, ListTaPriority>();
  if (ids.length === 0) return out;
  try {
    const batches = await mapChunks(chunkIds(ids, TA_PRIORITY_READ_BATCH_SIZE), async (chunk) => {
      const { data, error } = await client.rpc('candidate_ta_priority_bands', { p_candidate_ids: chunk });
      // At most one current row per candidate: more rows than ids is not an answer this read can trust.
      if (error || !Array.isArray(data) || data.length > chunk.length) return null;
      return data as unknown[];
    }, { stopWhen: (rows) => rows === null });
    for (const rows of batches) {
      if (!rows) throw new Error('ta_priority_read');
      for (const raw of rows) {
        if (!isRecord(raw)) throw new Error('ta_priority_read');
        const candidateId = idOf(raw.candidate_id);
        const assessmentId = idOf(raw.assessment_id);
        if (!candidateId || !assessmentId || !isBand(raw.band) || out.has(candidateId)) throw new Error('ta_priority_read');
        out.set(candidateId, { assessment_id: assessmentId, band: raw.band });
      }
    }
    return out;
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    logger.warn('db_error', { error_category: 'ta_priority_list_read', error_type: 'query_failed' });
    return null;
  }
}

export const TA_PRIORITY_READY_TTL_MS = 60_000;
export const TA_PRIORITY_NOT_READY_TTL_MS = 15_000;

let readiness: { ready: boolean; until: number } | null = null;
let readinessInFlight: Promise<boolean> | null = null;

/** Tests: forget the cached readiness. */
export function resetTaPriorityDbReady(): void {
  readiness = null;
  readinessInFlight = null;
}

/**
 * Whether this database has migration 0244 (the batch read answers an empty array), asked at most once a
 * minute per process; a failed or missing probe is "not ready", kept 15 seconds. Never rejects. The list's
 * `priority` filter is answered 422 while not ready, never a wider list.
 */
export async function taPriorityDbReady(client: TaPriorityRpcClient, opts: { now?: () => number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  if (readiness && now() < readiness.until) return readiness.ready;
  if (readinessInFlight) return readinessInFlight;
  readinessInFlight = (async () => {
    let ready = false;
    try {
      const { data, error } = await client.rpc('candidate_ta_priority_bands', { p_candidate_ids: [] });
      ready = !error && Array.isArray(data);
    } catch {
      ready = false;
    }
    readiness = { ready, until: now() + (ready ? TA_PRIORITY_READY_TTL_MS : TA_PRIORITY_NOT_READY_TTL_MS) };
    readinessInFlight = null;
    return ready;
  })();
  return readinessInFlight;
}
