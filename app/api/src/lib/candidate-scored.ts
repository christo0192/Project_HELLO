/**
 * lib/candidate-scored.ts — who Christy scored on given IST days (M047, ruling R68 follow-up):
 * the read behind `GET /api/candidates/scored` and Hiku's `candidates.scored`.
 *
 * THE RULE (the Candidates list's own, `latestAssessmentByCandidate` over `withoutR1Assessments`): a
 * candidate's verdict is their LATEST phone assessment (an assessment of an R1 / Lexy session never
 * counts). A candidate is "scored on day D" when that latest phone assessment was created on IST day D.
 * So a re-scored candidate is counted once, on the day of the newest score; a candidate whose older
 * score fell in the window but who was re-scored after it is not in the window at all.
 *
 * ONE SELECTED SET. The set is: candidates in the caller's scope (every candidate for a staff role, as
 * `candidateScope` says), optionally of one agent (`role_id`) and one Ashby job (`job_id`, the job of the
 * candidate's newest application link, as the list's job column), whose latest phone assessment is in the
 * window. `counts` cover that whole set; `rows` are that set narrowed by `recommendation` (when given),
 * newest score first, cut to `limit`. `matched` is how many rows the narrowing kept before the cut, and it
 * always equals `counts[recommendation]` (or `counts.total` without one): count and list cannot disagree.
 *
 * DECISION-USE BLOCK (an appeal), as the list: such a candidate is counted under `withheld`, never under a
 * verdict, and its row carries no verdict and no score. A recommendation filter never selects it; the
 * filter `withheld` does not exist (`none` means scored without a verdict).
 *
 * READS (all paged past the PostgREST row cap, all fail closed: any failed or truncated read is a
 * failure and the route answers 503, never zeros):
 *   1. assessments created in the window (candidate ids): `created_at >= start and < end`;
 *   2. every assessment of those candidates, newest first (`idx_v2_assess_candidate`), so the latest is
 *      known even when it is after the window;
 *   3. which of their sessions are R1 sessions (primary key reads);
 *   4. the candidates themselves, scope and agent applied in the query (owner_id, role_id);
 *   5. only with `job_id`: the candidates' newest Ashby links (`readCandidateLinkRows`).
 * The first read has no index on `assessments.created_at` (only candidate_id, scorecard_version_id and,
 * while the impact backfill ran, session_id): Postgres scans the table and filters. Assessments grow with
 * screenings (thousands, not millions); revisit with an index if that changes. No migration here.
 */
import type { LatestAssessmentRow } from './candidate-list-enrichment.js';

export const SCORED_MAX_DAYS = 31;
export const SCORED_DEFAULT_LIMIT = 50;
export const SCORED_MAX_LIMIT = 100;
export const SCORED_RECOMMENDATIONS = ['advance', 'hold', 'reject', 'none'] as const;
export type ScoredRecommendation = (typeof SCORED_RECOMMENDATIONS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ScoredQuery {
  from: string;
  to: string;
  roleId: string | null;
  jobId: string | null;
  recommendation: ScoredRecommendation | null;
  limit: number;
}

/** A real calendar day, 2000 to 2100. */
function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && y >= 2000 && y <= 2100;
}

/** The query string, or null when any key is missing, malformed, unknown or repeated. */
export function parseScoredQuery(raw: Record<string, unknown>): ScoredQuery | null {
  const allowed = new Set(['from', 'to', 'role_id', 'job_id', 'recommendation', 'limit']);
  for (const [key, value] of Object.entries(raw)) if (!allowed.has(key) || typeof value !== 'string') return null;
  const { from, to } = raw;
  if (!isDay(from) || !isDay(to) || from > to) return null;
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1 > SCORED_MAX_DAYS) return null;
  const roleId = raw.role_id === undefined ? null : String(raw.role_id);
  const jobId = raw.job_id === undefined ? null : String(raw.job_id);
  if ((roleId !== null && !UUID_RE.test(roleId)) || (jobId !== null && !UUID_RE.test(jobId))) return null;
  const recommendation = raw.recommendation === undefined ? null : String(raw.recommendation);
  if (recommendation !== null && !(SCORED_RECOMMENDATIONS as readonly string[]).includes(recommendation)) return null;
  let limit = SCORED_DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (!/^\d{1,3}$/.test(String(raw.limit))) return null;
    limit = Number(raw.limit);
    if (limit < 1 || limit > SCORED_MAX_LIMIT) return null;
  }
  return { from, to, roleId: roleId?.toLowerCase() ?? null, jobId: jobId?.toLowerCase() ?? null, recommendation: recommendation as ScoredRecommendation | null, limit };
}

/** The UTC instants an IST day window starts and ends at (end exclusive). */
export function istWindow(from: string, to: string): { start: string; end: string } {
  const start = Date.parse(`${from}T00:00:00.000Z`) - IST_OFFSET_MS;
  const end = Date.parse(`${to}T00:00:00.000Z`) - IST_OFFSET_MS + DAY_MS;
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export type ScoredScope = { kind: 'all' } | { kind: 'owner'; ownerId: string };

/** The candidate columns the answer is built from. */
export const SCORED_CANDIDATE_COLUMNS = 'id,name,email,phone_e164,status,role_id,created_at,decision_use_blocked_at,owner_id';

export interface ScoredReads {
  /** Read 1: the candidate id of every assessment created in [start, end). Null on any failure. */
  assessmentsInWindow(start: string, end: string): Promise<Array<{ candidate_id: string }> | null>;
  /** Read 2: every assessment of these candidates, newest first per candidate. Null on any failure. */
  assessmentsOf(candidateIds: readonly string[]): Promise<LatestAssessmentRow[] | null>;
  /** Read 3: the R1 sessions among these assessments' sessions. Null on any failure. */
  r1SessionsAmong(rows: readonly LatestAssessmentRow[]): Promise<Set<string> | null>;
  /** Read 4: these candidates, scope and agent applied in the query. Null on any failure. */
  candidates(ids: readonly string[], scope: ScoredScope, roleId: string | null): Promise<Array<Record<string, unknown>> | null>;
  /** Read 5: each candidate's job (the newest link's mapping id). Null on any failure or truncation. */
  jobsOf(ids: readonly string[]): Promise<Map<string, string> | null>;
}

export interface ScoredRow {
  id: string;
  name: string | null;
  email: string | null;
  phone_e164: string | null;
  status: string | null;
  role_id: string | null;
  created_at: string | null;
  recommendation: 'advance' | 'hold' | 'reject' | null;
  overall_score: number | null;
  scored_at: string;
  scores_withheld: boolean;
}

export interface ScoredAnswer {
  from: string;
  to: string;
  window: { start: string; end: string };
  filters: { role_id: string | null; job_id: string | null; recommendation: ScoredRecommendation | null };
  counts: { total: number; advance: number; hold: number; reject: number; none: number; withheld: number };
  matched: number;
  limit: number;
  truncated: boolean;
  rows: ScoredRow[];
}

const RECS = new Set(['advance', 'hold', 'reject']);

/**
 * The scored set for this query and scope. `redactPhone` is the list's own redaction for the caller's
 * role. Null when any read failed (the route answers 503).
 */
export async function readScoredCandidates(
  reads: ScoredReads,
  query: ScoredQuery,
  scope: ScoredScope,
  redactPhone: (row: Record<string, unknown>) => Record<string, unknown>,
): Promise<ScoredAnswer | null> {
  const window = istWindow(query.from, query.to);
  const empty = (): ScoredAnswer => ({
    from: query.from, to: query.to, window, filters: { role_id: query.roleId, job_id: query.jobId, recommendation: query.recommendation },
    counts: { total: 0, advance: 0, hold: 0, reject: 0, none: 0, withheld: 0 }, matched: 0, limit: query.limit, truncated: false, rows: [],
  });

  const inWindow = await reads.assessmentsInWindow(window.start, window.end);
  if (inWindow === null) return null;
  const ids = [...new Set(inWindow.map((r) => r.candidate_id).filter((id): id is string => typeof id === 'string'))];
  if (ids.length === 0) return empty();

  const all = await reads.assessmentsOf(ids);
  if (all === null) return null;
  const r1 = await reads.r1SessionsAmong(all);
  if (r1 === null) return null;
  // The latest PHONE assessment per candidate (rows are newest first per candidate).
  const latest = new Map<string, LatestAssessmentRow>();
  for (const row of all) {
    if (row.session_id && r1.has(row.session_id)) continue;
    if (!latest.has(row.candidate_id)) latest.set(row.candidate_id, row);
  }
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  const scoredIds = [...latest.entries()]
    .filter(([, a]) => {
      const t = Date.parse(a.created_at);
      return Number.isFinite(t) && t >= startMs && t < endMs;
    })
    .map(([id]) => id);
  if (scoredIds.length === 0) return empty();
  const scoredSet = new Set(scoredIds);

  const candidates = await reads.candidates(scoredIds, scope, query.roleId);
  if (candidates === null) return null;
  let jobs: Map<string, string> | null = null;
  if (query.jobId) {
    jobs = await reads.jobsOf(candidates.map((c) => String(c.id)));
    if (jobs === null) return null;
  }

  const answer = empty();
  const selected: ScoredRow[] = [];
  for (const raw of candidates) {
    const id = typeof raw.id === 'string' ? raw.id : null;
    const assessment = id ? latest.get(id) : undefined;
    if (!id || !assessment || !scoredSet.has(id)) continue;
    // Belt and braces: the read applied scope and agent; a row that says otherwise is left out.
    // owner_id is read for this check only (review N4) and never answered.
    if (scope.kind === 'owner' && raw.owner_id !== scope.ownerId) continue;
    if (query.roleId && raw.role_id !== query.roleId) continue;
    if (jobs && jobs.get(id) !== query.jobId) continue;
    const withheld = raw.decision_use_blocked_at !== null;
    const rec = !withheld && typeof assessment.recommendation === 'string' && RECS.has(assessment.recommendation)
      ? (assessment.recommendation as 'advance' | 'hold' | 'reject')
      : null;
    const score = withheld || assessment.overall_score == null || Number.isNaN(Number(assessment.overall_score)) ? null : Number(assessment.overall_score);
    if (withheld) answer.counts.withheld += 1;
    else answer.counts[rec ?? 'none'] += 1;
    answer.counts.total += 1;
    const shown = redactPhone({ ...raw });
    selected.push({
      id,
      name: typeof shown.name === 'string' ? shown.name : null,
      email: typeof shown.email === 'string' ? shown.email : null,
      phone_e164: typeof shown.phone_e164 === 'string' ? shown.phone_e164 : null,
      status: typeof shown.status === 'string' ? shown.status : null,
      role_id: typeof shown.role_id === 'string' ? shown.role_id : null,
      created_at: typeof shown.created_at === 'string' ? shown.created_at : null,
      recommendation: rec,
      overall_score: score,
      scored_at: new Date(Date.parse(assessment.created_at)).toISOString(),
      scores_withheld: withheld,
    });
  }
  const narrowed = query.recommendation === null
    ? selected
    : selected.filter((r) => !r.scores_withheld && (query.recommendation === 'none' ? r.recommendation === null : r.recommendation === query.recommendation));
  narrowed.sort((a, b) => (a.scored_at !== b.scored_at ? (a.scored_at < b.scored_at ? 1 : -1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  answer.matched = narrowed.length;
  answer.rows = narrowed.slice(0, query.limit);
  answer.truncated = narrowed.length > answer.rows.length;
  return answer;
}
