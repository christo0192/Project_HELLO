/**
 * Ask Hiku's own review (M047 S3): the ONLY code that touches the review tables.
 *
 *  - `loadCurrentReview`: a candidate's one current review with its criteria (service role client, the same
 *    pattern the other Hiku stores use).
 *  - `decideReuse`: a PURE decision. A stored review is reused only when it is fresh in both halves, and
 *    covers every criterion key asked. The first half is what the database knows (a newer non-R1 assessment,
 *    or older than 90 days: `isReviewStale`, the same rule as the view's `stale` column). The second half only
 *    the API knows: the reviewer prompt hash and the packet version now in force.
 *  - `storeReview`: stores a review through the database function `screening_v2.hiku_review_store`, in ONE
 *    call, and maps its three refusals to typed results:
 *        55000  erasure_or_restriction_open   "erasure or restriction open, nothing stored"
 *        P0002  candidate_gone                "candidate gone"
 *        22023  bad_arguments                 "bad arguments" (a bug: the code is logged, never the payload)
 *    Sizes are checked here first with margin (limits.ts) so the database's own checks never fire.
 *
 * One current review per candidate: a re-review for any reason supersedes the previous one, so the caller must
 * carry the union of the criteria already stored and now asked (criteria.ts `unionCriteria`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { chunkIds } from '../../id-batches.js';
import { createLogger } from '../../logger.js';
import { HikuStoreError } from '../store.js';
import type { ConfidenceBasis } from './confidence.js';
import type { Criterion } from './criteria.js';
import { DB_TEXT_LIMITS, fitEvidence, fitMetrics, OWN_JSONB_LIMITS, pgJsonbOctets, type StoredMetric } from './limits.js';
import { CRITERION_KEY_RE, CRITERION_RESULTS } from './schema.js';
import { codePointLength } from './text.js';
import type { Agreement, HikuVerdict, ScorerRecommendation } from './verdict.js';

/** The view's rule: a review older than this is stale. */
export const REVIEW_MAX_AGE_DAYS = 90;
const DAY_MS = 86_400_000;

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const SHA = z.string().regex(/^[0-9a-f]{64}$/);

export interface NewReview {
  candidateId: string;
  sessionId: string;
  assessmentId: string;
  assessmentRevision: number;
  scorecardVersionId: string | null;
  roleId: string | null;
  jobMappingId: string | null;
  packetSha256: string;
  packetVersion: number;
  reviewerPromptSha256: string;
  model: string;
  effort: string;
  verdict: HikuVerdict;
  scorerRecommendation: ScorerRecommendation | null;
  agreement: Agreement;
  confidence: 'high' | 'medium' | 'low';
  confidenceBasis: ConfidenceBasis;
  metrics: StoredMetric[];
  /** Every criterion key the review carries (the union), at most 16. */
  criteriaSeen: string[];
  summary: string;
  quotesDropped: number;
  injectionSeen: boolean;
  /** No recruiter outcome was in the packet. Always true for a packet built by packet.ts. */
  blind: boolean;
  requestedBy: string | null;
  conversationId: string | null;
  runId: string | null;
  costUsd: number;
}

export interface NewReviewCriterion {
  key: string;
  label: string;
  result: (typeof CRITERION_RESULTS)[number];
  finding: string;
  evidence: Array<{ turn: number; quote: string }>;
  confidence: 'high' | 'medium' | 'low';
}

const newReviewShape = z.object({
  candidateId: UUID,
  sessionId: UUID,
  assessmentId: UUID,
  assessmentRevision: z.number().int().min(1),
  scorecardVersionId: UUID.nullable(),
  roleId: UUID.nullable(),
  jobMappingId: UUID.nullable(),
  packetSha256: SHA,
  packetVersion: z.number().int().min(1),
  reviewerPromptSha256: SHA,
  model: z.string().min(1),
  effort: z.string().min(1),
  verdict: z.enum(['select', 'borderline', 'reject', 'cannot_judge']),
  scorerRecommendation: z.enum(['advance', 'hold', 'reject']).nullable(),
  agreement: z.enum(['agrees', 'more_positive', 'more_negative', 'uncertain', 'not_comparable']),
  confidence: z.enum(['high', 'medium', 'low']),
  criteriaSeen: z.array(z.string().regex(CRITERION_KEY_RE)).max(16),
  summary: z.string(),
  quotesDropped: z.number().int().min(0),
  injectionSeen: z.boolean(),
  blind: z.boolean(),
  requestedBy: UUID.nullable(),
  conversationId: UUID.nullable(),
  runId: UUID.nullable(),
  costUsd: z.number().min(0).max(1_000_000),
});

const criterionShape = z.object({
  key: z.string().regex(CRITERION_KEY_RE),
  label: z.string().min(1),
  result: z.enum(CRITERION_RESULTS),
  finding: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
});

export type StoreCode = 'erasure_or_restriction_open' | 'candidate_gone' | 'bad_arguments' | 'store_failed';
export type StoreResult = { ok: true; id: string; trimmed: boolean } | { ok: false; code: StoreCode; sqlstate?: string };

/** The words for each refusal (fixed text for logs and callers; no candidate data in any). */
export const STORE_REFUSAL_TEXT: Readonly<Record<StoreCode, string>> = Object.freeze({
  erasure_or_restriction_open: 'An erasure or restriction request is open for this candidate; nothing was stored.',
  candidate_gone: 'The candidate no longer exists; nothing was stored.',
  bad_arguments: 'The review was refused as malformed; nothing was stored.',
  store_failed: 'The review could not be stored.',
});

export type ReviewStoreLog = (event: 'review_store_refused', fields: { code: StoreCode; sqlstate?: string }) => void;

function defaultLog(): ReviewStoreLog {
  const logger = createLogger('hiku');
  return (event, fields) => {
    try {
      logger.warn('unknown_event', { error_category: event, error_type: fields.sqlstate ?? fields.code });
    } catch {
      // Logging must never decide whether a review is stored.
    }
  };
}

const bad = (sqlstate?: string): StoreResult => ({ ok: false, code: 'bad_arguments', ...(sqlstate ? { sqlstate } : {}) });

/** The review and its criteria as the function's two JSON arguments, or null when they do not pass our checks. */
export function reviewArguments(review: NewReview, criteria: readonly NewReviewCriterion[]): { p_review: Record<string, unknown>; p_criteria: Array<Record<string, unknown>>; trimmed: boolean } | null {
  const r = newReviewShape.safeParse(review);
  if (!r.success) return null;
  if (codePointLength(review.summary) > DB_TEXT_LIMITS.summary) return null;
  if (review.model.length > DB_TEXT_LIMITS.model || review.effort.length > DB_TEXT_LIMITS.effort) return null;
  if (review.criteriaSeen.length !== criteria.length) return null;

  const seen = new Set<string>();
  const outCriteria: Array<Record<string, unknown>> = [];
  let trimmed = false;
  for (const c of criteria) {
    const ok = criterionShape.safeParse(c);
    if (!ok.success || seen.has(c.key)) return null;
    seen.add(c.key);
    if (codePointLength(c.label) > DB_TEXT_LIMITS.criterionLabel || codePointLength(c.finding) > DB_TEXT_LIMITS.criterionFinding) return null;
    const evidence = fitEvidence(c.evidence);
    trimmed = trimmed || evidence.trimmed;
    outCriteria.push({ criterion_key: c.key, label: c.label, result: c.result, finding: c.finding, evidence: evidence.value, confidence: c.confidence });
  }
  if (review.criteriaSeen.some((k) => !seen.has(k))) return null;

  const metrics = fitMetrics(review.metrics);
  trimmed = trimmed || metrics.trimmed;
  if (metrics.octets > OWN_JSONB_LIMITS.metrics) return null;
  if (pgJsonbOctets(review.confidenceBasis) > OWN_JSONB_LIMITS.confidenceBasis) return null;

  return {
    trimmed,
    p_criteria: outCriteria,
    p_review: {
      candidate_id: review.candidateId,
      session_id: review.sessionId,
      assessment_id: review.assessmentId,
      assessment_revision: review.assessmentRevision,
      scorecard_version_id: review.scorecardVersionId,
      role_id: review.roleId,
      job_mapping_id: review.jobMappingId,
      packet_sha256: review.packetSha256,
      packet_version: review.packetVersion,
      reviewer_prompt_sha256: review.reviewerPromptSha256,
      model: review.model,
      effort: review.effort,
      verdict: review.verdict,
      scorer_recommendation: review.scorerRecommendation,
      agreement: review.agreement,
      confidence: review.confidence,
      confidence_basis: review.confidenceBasis,
      metrics: metrics.value,
      criteria_seen: review.criteriaSeen,
      summary: review.summary,
      quotes_dropped: review.quotesDropped,
      injection_seen: review.injectionSeen,
      blind: review.blind,
      requested_by: review.requestedBy,
      conversation_id: review.conversationId,
      run_id: review.runId,
      cost_usd: review.costUsd,
    },
  };
}

/**
 * Store a review in ONE database call (`screening_v2.hiku_review_store`). The function supersedes the
 * candidate's current review, inserts the new one and its criteria, and refuses for an erased or restricted
 * candidate. Never throws; never logs the payload.
 */
export async function storeReview(client: SupabaseClient, review: NewReview, criteria: readonly NewReviewCriterion[], log: ReviewStoreLog = defaultLog()): Promise<StoreResult> {
  const args = reviewArguments(review, criteria);
  if (!args) {
    log('review_store_refused', { code: 'bad_arguments' });
    return bad();
  }
  let data: unknown;
  let error: { code?: string } | null;
  try {
    const res = await client.rpc('hiku_review_store', { p_review: args.p_review, p_criteria: args.p_criteria });
    data = res.data;
    error = res.error as { code?: string } | null;
  } catch {
    log('review_store_refused', { code: 'store_failed' });
    return { ok: false, code: 'store_failed' };
  }
  if (error) {
    const sqlstate = typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
    const code: StoreCode = sqlstate === '55000' ? 'erasure_or_restriction_open' : sqlstate === 'P0002' ? 'candidate_gone' : sqlstate === '22023' ? 'bad_arguments' : 'store_failed';
    log('review_store_refused', { code, ...(sqlstate ? { sqlstate } : {}) });
    return { ok: false, code, ...(sqlstate ? { sqlstate } : {}) };
  }
  if (typeof data !== 'string' || !UUID.safeParse(data).success) {
    log('review_store_refused', { code: 'store_failed' });
    return { ok: false, code: 'store_failed' };
  }
  return { ok: true, id: data, trimmed: args.trimmed };
}

// ── reading the current review ─────────────────────────────────────────

export interface StoredReviewCriterion {
  key: string;
  label: string;
  result: string;
  finding: string;
  evidence: unknown;
  confidence: string;
}

export interface StoredReview {
  id: string;
  candidateId: string;
  sessionId: string;
  assessmentId: string;
  assessmentRevision: number;
  packetSha256: string;
  packetVersion: number;
  reviewerPromptSha256: string;
  verdict: HikuVerdict;
  scorerRecommendation: ScorerRecommendation | null;
  agreement: Agreement;
  confidence: 'high' | 'medium' | 'low';
  confidenceBasis: unknown;
  metrics: unknown;
  summary: string;
  quotesDropped: number;
  injectionSeen: boolean;
  createdAt: string;
  /** The model that wrote the review (display only), when the read carries it. */
  model?: string | null;
  criteria: StoredReviewCriterion[];
}

const REVIEW_COLUMNS = 'id, candidate_id, session_id, assessment_id, assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256, verdict, scorer_recommendation, agreement, confidence, confidence_basis, metrics, summary, quotes_dropped, injection_seen, model, created_at';
const CRITERION_COLUMNS = 'criterion_key, label, result, finding, evidence, confidence';

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toStoredReview(row: Row, criteriaRows: readonly Row[]): StoredReview {
  const id = str(row.id);
  const candidateId = str(row.candidate_id);
  const sessionId = str(row.session_id);
  const assessmentId = str(row.assessment_id);
  const created = str(row.created_at);
  if (!id || !candidateId || !sessionId || !assessmentId || !created || typeof row.assessment_revision !== 'number' || typeof row.packet_version !== 'number'
    || !str(row.packet_sha256) || !str(row.reviewer_prompt_sha256) || !str(row.verdict) || !str(row.agreement) || !str(row.confidence)) {
    throw new HikuStoreError('hiku_review_bad_row');
  }
  return {
    id,
    candidateId,
    sessionId,
    assessmentId,
    assessmentRevision: row.assessment_revision,
    packetSha256: row.packet_sha256 as string,
    packetVersion: row.packet_version,
    reviewerPromptSha256: row.reviewer_prompt_sha256 as string,
    verdict: row.verdict as HikuVerdict,
    scorerRecommendation: (str(row.scorer_recommendation) as ScorerRecommendation | null) ?? null,
    agreement: row.agreement as Agreement,
    confidence: row.confidence as 'high' | 'medium' | 'low',
    confidenceBasis: row.confidence_basis ?? {},
    metrics: row.metrics ?? [],
    summary: str(row.summary) ?? '',
    quotesDropped: typeof row.quotes_dropped === 'number' ? row.quotes_dropped : 0,
    injectionSeen: row.injection_seen === true,
    createdAt: created,
    ...(str(row.model) ? { model: str(row.model) } : {}),
    criteria: criteriaRows.flatMap((c) => {
      const key = str(c.criterion_key);
      const label = str(c.label);
      return key && label ? [{ key, label, result: str(c.result) ?? 'unclear', finding: str(c.finding) ?? '', evidence: c.evidence ?? [], confidence: str(c.confidence) ?? 'low' }] : [];
    }),
  };
}

/**
 * A candidate's current review (the one not superseded) with its criteria, or null when there is none. Reads the
 * tables with the service role client. A read error throws `HikuStoreError('hiku_review_read')`: the caller must
 * not treat "could not read" as "no review".
 */
export async function loadCurrentReview(client: SupabaseClient, candidateId: string): Promise<StoredReview | null> {
  if (!UUID.safeParse(candidateId).success) throw new HikuStoreError('hiku_review_read');
  const { data, error } = await client.from('hiku_candidate_reviews').select(REVIEW_COLUMNS).eq('candidate_id', candidateId).is('superseded_at', null).maybeSingle();
  if (error) throw new HikuStoreError('hiku_review_read');
  if (!data) return null;
  const row = data as Row;
  const reviewId = str(row.id);
  if (!reviewId) throw new HikuStoreError('hiku_review_bad_row');
  const crit = await client.from('hiku_review_criteria').select(CRITERION_COLUMNS).eq('review_id', reviewId);
  if (crit.error) throw new HikuStoreError('hiku_review_read');
  return toStoredReview(row, (crit.data ?? []) as Row[]);
}

/** The criteria a stored review carries, in the shape the union rule takes. */
export function criteriaOf(review: StoredReview): Criterion[] {
  return review.criteria.map((c) => ({ key: c.key, label: c.label }));
}

// ── staleness and reuse ────────────────────────────────────────────────

/**
 * The database half of "stale", the same rule as the `stale` column of `hiku_read.candidate_reviews`: the
 * candidate's latest non-R1 assessment is no longer the one reviewed, or the review is over 90 days old.
 * `latestAssessmentId` is null when the caller found no assessment (then the review cannot be reused).
 */
export function isReviewStale(review: Pick<StoredReview, 'assessmentId' | 'createdAt'>, latestAssessmentId: string | null, nowMs: number): boolean {
  if (latestAssessmentId === null || latestAssessmentId !== review.assessmentId) return true;
  const created = Date.parse(review.createdAt);
  return !Number.isFinite(created) || created < nowMs - REVIEW_MAX_AGE_DAYS * DAY_MS;
}

export type ReuseReason = 'no_current_review' | 'stale' | 'stale_unknown' | 'reviewer_prompt_changed' | 'packet_version_changed' | 'criteria_missing';

export interface ReuseInput {
  current: StoredReview | null;
  /** The database half (the view's `stale`, or `isReviewStale`). null = could not be told: review again. */
  viewStale: boolean | null;
  /** The API's half: the reviewer prompt hash and packet version in force now. */
  currentReviewerPromptSha256: string;
  currentPacketVersion: number;
  /** Every criterion key asked this time. */
  askedCriterionKeys: readonly string[];
}

export type ReuseDecision =
  | { action: 'reuse'; review: StoredReview }
  | { action: 'review'; reasons: ReuseReason[]; missingCriterionKeys: string[] };

/**
 * Reuse a stored review only when ALL hold: it exists, the database half says fresh, the reviewer prompt and
 * the packet version are the current ones, and every asked criterion key is covered. Otherwise a whole new
 * review is made (which supersedes the old one and so carries the union of the criteria).
 */
export function decideReuse(input: ReuseInput): ReuseDecision {
  const reasons: ReuseReason[] = [];
  const review = input.current;
  if (!review) return { action: 'review', reasons: ['no_current_review'], missingCriterionKeys: [...new Set(input.askedCriterionKeys)] };
  if (input.viewStale === null) reasons.push('stale_unknown');
  else if (input.viewStale) reasons.push('stale');
  if (review.reviewerPromptSha256 !== input.currentReviewerPromptSha256) reasons.push('reviewer_prompt_changed');
  if (review.packetVersion !== input.currentPacketVersion) reasons.push('packet_version_changed');
  const have = new Set(review.criteria.map((c) => c.key));
  const missing = [...new Set(input.askedCriterionKeys)].filter((k) => !have.has(k));
  if (missing.length > 0) reasons.push('criteria_missing');
  return reasons.length === 0 ? { action: 'reuse', review } : { action: 'review', reasons, missingCriterionKeys: missing };
}

// ── runs, bulk reads and the day's spend (the reviewer job and the tools) ──

export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface ReviewRun {
  id: string;
  requestedBy: string;
  conversationId: string | null;
  candidateCount: number;
  criteria: Criterion[];
  status: RunStatus;
  costUsd: number;
  createdAt: string;
}

/** What the job and the tools need from the review tables (a memory double in tests). */
export interface ReviewDb {
  /** The current review of each candidate that has one, with its criteria. */
  current(candidateIds: readonly string[]): Promise<Map<string, StoredReview>>;
  /** The current reviews that were made by one run. */
  ofRun(runId: string): Promise<StoredReview[]>;
  store(review: NewReview, criteria: readonly NewReviewCriterion[]): Promise<StoreResult>;
  createRun(input: { requestedBy: string; conversationId: string | null; candidateCount: number; criteria: readonly Criterion[] }): Promise<string>;
  getRun(runId: string): Promise<ReviewRun | null>;
  setRunStatus(runId: string, status: RunStatus): Promise<void>;
  addRunCost(runId: string, usd: number): Promise<void>;
  /** USD charged by runs created at or after an instant (the day's review spend). */
  spendSince(sinceIso: string): Promise<number>;
}

const RUN_COLUMNS = 'id, requested_by, conversation_id, candidate_count, criteria, status, cost_usd, created_at';
const RUN_STATUSES: readonly string[] = ['queued', 'running', 'done', 'failed', 'cancelled'];

function toRun(row: Row): ReviewRun {
  const id = str(row.id);
  const by = str(row.requested_by);
  const status = str(row.status);
  const created = str(row.created_at);
  if (!id || !by || !status || !RUN_STATUSES.includes(status) || !created || typeof row.candidate_count !== 'number') throw new HikuStoreError('hiku_review_bad_row');
  const criteria = (Array.isArray(row.criteria) ? row.criteria : []).flatMap((c) => {
    const o = c && typeof c === 'object' ? (c as Row) : null;
    return o && str(o.key) && str(o.label) ? [{ key: str(o.key)!, label: str(o.label)! }] : [];
  });
  return { id, requestedBy: by, conversationId: str(row.conversation_id), candidateCount: row.candidate_count, criteria, status: status as RunStatus, costUsd: Number(row.cost_usd) || 0, createdAt: created };
}

export function createSupabaseReviewDb(client: SupabaseClient, log?: ReviewStoreLog): ReviewDb {
  async function withCriteria(rows: readonly Row[]): Promise<StoredReview[]> {
    const ids = rows.map((r) => str(r.id)).filter((x): x is string => x !== null);
    const byReview = new Map<string, Row[]>();
    for (const chunk of chunkIds(ids)) {
      const { data, error } = await client.from('hiku_review_criteria').select(`review_id, ${CRITERION_COLUMNS}`).in('review_id', chunk);
      if (error) throw new HikuStoreError('hiku_review_read');
      for (const c of (data ?? []) as Row[]) {
        const k = str(c.review_id);
        if (k) byReview.set(k, [...(byReview.get(k) ?? []), c]);
      }
    }
    return rows.map((r) => toStoredReview(r, byReview.get(String(r.id)) ?? []));
  }
  return {
    async current(candidateIds) {
      const out = new Map<string, StoredReview>();
      for (const chunk of chunkIds([...new Set(candidateIds)], 50)) {
        const { data, error } = await client.from('hiku_candidate_reviews').select(REVIEW_COLUMNS).in('candidate_id', chunk).is('superseded_at', null);
        if (error) throw new HikuStoreError('hiku_review_read');
        for (const r of await withCriteria((data ?? []) as Row[])) out.set(r.candidateId, r);
      }
      return out;
    },
    async ofRun(runId) {
      const { data, error } = await client.from('hiku_candidate_reviews').select(REVIEW_COLUMNS).eq('run_id', runId).is('superseded_at', null).limit(200);
      if (error) throw new HikuStoreError('hiku_review_read');
      return withCriteria((data ?? []) as Row[]);
    },
    store: (review, criteria) => storeReview(client, review, criteria, log),
    async createRun(input) {
      const { data, error } = await client
        .from('hiku_review_runs')
        .insert({ requested_by: input.requestedBy, conversation_id: input.conversationId, candidate_count: input.candidateCount, criteria: input.criteria.map((c) => ({ key: c.key, label: c.label })), status: 'queued' })
        .select('id')
        .single();
      const id = str((data as Row | null)?.id);
      if (error || !id) throw new HikuStoreError('hiku_review_run_insert');
      return id;
    },
    async getRun(runId) {
      const { data, error } = await client.from('hiku_review_runs').select(RUN_COLUMNS).eq('id', runId).maybeSingle();
      if (error) throw new HikuStoreError('hiku_review_read');
      return data ? toRun(data as Row) : null;
    },
    async setRunStatus(runId, status) {
      const { error } = await client.from('hiku_review_runs').update({ status }).eq('id', runId);
      if (error) throw new HikuStoreError('hiku_review_run_update');
    },
    async addRunCost(runId, usd) {
      if (!(usd > 0)) return;
      // Optimistic: two jobs of one run may finish together; retry when the cost moved under us.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const { data, error } = await client.from('hiku_review_runs').select('cost_usd').eq('id', runId).maybeSingle();
        if (error || !data) throw new HikuStoreError('hiku_review_run_update');
        const before = Number((data as Row).cost_usd) || 0;
        const { data: done, error: err2 } = await client.from('hiku_review_runs').update({ cost_usd: Math.round((before + usd) * 1e6) / 1e6 }).eq('id', runId).eq('cost_usd', (data as Row).cost_usd as number).select('id');
        if (err2) throw new HikuStoreError('hiku_review_run_update');
        if (Array.isArray(done) && done.length === 1) return;
      }
      throw new HikuStoreError('hiku_review_run_update');
    },
    async spendSince(sinceIso) {
      const { data, error } = await client.from('hiku_review_runs').select('cost_usd').gte('created_at', sinceIso).limit(1_000);
      if (error) throw new HikuStoreError('hiku_review_read');
      return ((data ?? []) as Row[]).reduce((n, r) => n + (Number(r.cost_usd) || 0), 0);
    },
  };
}
