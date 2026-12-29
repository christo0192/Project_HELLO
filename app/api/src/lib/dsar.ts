/**
 * GOV-05: DSAR (Data Subject Access Request) export/delete/correct
 * route foundations.
 *
 * DESIGN:
 *   - DSAR lifecycle: pending → in_progress → fulfilled | rejected | cancelled
 *   - Export: collects all candidate data into a structured JSON payload.
 *     Never includes secrets, tokens, or internal IDs that could enable
 *     privilege escalation.
 *   - Delete: performs cascading erasure through candidate-related entities.
 *     Blocked by active legal holds (GOV-04). Audits every step.
 *   - Correct: applies targeted corrections to candidate fields + metadata.
 *     Never allows correction of audit log or governance data.
 *   - Negative constraint: job_application consent alone (consent_source =
 *     'job_application') cannot unlock recording or outbound data export.
 *     Explicit recording consent is required.
 *   - Negative constraint: legal hold refuses deletion with audit.
 *
 * DEPENDENCY INJECTION: All functions accept an optional Supabase client
 * override for test isolation.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase as defaultSupabase } from './supabase.js';
import { mustRead, isNoRow, tryWrite } from './db-checked.js';
import { chunkIds, readAllPages } from './id-batches.js';
import { createLogger } from './logger.js';
import type { EventName } from './logger.js';
import {
  getActiveLegalHolds,
  attemptErasure,
  recordGovernanceAudit,
  governanceCorrelationId,
} from './retention.js';
import type { LegalHold } from './retention.js';
import { eraseCandidateR1Recordings, listCandidateR1Recordings } from './r1/recording/dsar-step.js';

const dsarLogger = createLogger('dsar');

// ── Type exports ─────────────────────────────────────────────────────

export type DSARRequestType = 'export' | 'delete' | 'correct' | 'restrict';

export type DSARStatus = 'pending' | 'in_progress' | 'fulfilled' | 'rejected' | 'cancelled';

export interface DSARRequest {
  id: string;
  candidateId: string;
  requestType: DSARRequestType;
  requestStatus: DSARStatus;
  requestedBy: string;
  requestedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  fulfilledAt: string | null;
  rejectionReason: string | null;
  legalHoldBlocked: boolean;
  notes: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface DSARExportResult {
  requestId: string;
  candidate: Record<string, unknown>;
  sessions: Record<string, unknown>[];
  assessments: Record<string, unknown>[];
  transcripts: Record<string, unknown>[];
  resumes: Record<string, unknown>[];
  recordings: Record<string, unknown>[];
  /**
   * R1 interview recordings (metadata only, never a URL). Present only when the candidate has any,
   * so an export without R1 is byte-identical to before.
   */
  r1_recordings?: Record<string, unknown>[];
  /**
   * Ask Hiku's own reviews of this candidate's calls (migration 0229), with the answer to each criterion. Present
   * only when the candidate has any, so an export without a review is byte-identical to before. Left out: who
   * asked, the chat and the run, the cost, the hashes of what the reviewer was given, the model and the effort.
   */
  hiku_reviews?: Record<string, unknown>[];
  /**
   * The review priority rows (migration 0244, M058): the order-of-review band the TA priority agent stored for
   * this candidate while their TA decision was pending, every column. Present only when the candidate has any,
   * so an export without one is byte-identical to before.
   */
  ta_priorities?: Record<string, unknown>[];
  /**
   * The accent listening results (migration 0245, M060): what the voice model heard in the candidate's consented
   * phone recordings, one row per model version, every column (no pitch is ever stored). Present only when the
   * candidate has any, so an export without one is byte-identical to before.
   */
  accent_scores?: Record<string, unknown>[];
  // Recording/outbound data is only included when explicit recording consent exists,
  // not from job_application consent alone.
  recordingDataIncluded: boolean;
  exportedAt: string;
}

export interface DSARDeleteResult {
  success: boolean;
  deletedEntities: string[];
  blockedByLegalHolds: LegalHold[];
  auditEntryId: string | null;
  /** Set when the deletion stopped at a step: the same stable codes as the failure audit entry. */
  failure?: { stage: string; code: string };
  /** What the do-not-call list said for this person. Absent: it was not asked, or it failed. */
  doNotCall?: DoNotCall;
}

/** `no_number`: there was nothing to put on the list, and a number that is saved later is not on it either. */
export type DoNotCall = 'added' | 'already_listed' | 'no_number';

/** The request was rejected or cancelled: nothing may be deleted for it. */
export const ERASURE_REQUEST_CLOSED = 'request_closed';
/** The person has rows in {@link UNDELETABLE_TABLES}: deletion is not possible yet. */
export const ERASURE_UNDELETABLE_RECORDS = 'undeletable_records_present';
/** The person has a stored file (uploaded resume, call recording) that this routine does not remove: deletion is not possible yet. */
export const ERASURE_STORED_FILES = 'stored_files_present';
/** An active erasure exception protects something this routine would delete. */
export const ERASURE_EXCEPTION_ACTIVE = 'erasure_exception_active';

/**
 * Tables that keep the candidate row, or a session row, from being deleted: the four phone tables refer to
 * the candidate with ON DELETE RESTRICT, and the reconciliation log is append-only, so its ON DELETE SET NULL
 * is refused too. This routine does not delete them, so it stops before it deletes anything else.
 */
export const UNDELETABLE_TABLES = [
  'phone_engagements',
  'phone_number_verifications',
  'phone_rescreen_requests',
  'phone_test_gates',
  'reconciliation_log',
] as const;

export interface DSARCorrectResult {
  success: boolean;
  corrections: Array<{ field: string; oldValue: unknown; newValue: unknown }>;
  /**
   * Corrections REFUSED by policy, with a stable machine reason.
   *
   * A rectification denied on policy grounds must be visible. Without this the
   * caller receives `200 {success: true}` with the field simply absent from
   * `corrections` — indistinguishable from a no-op — and the governance audit
   * records `corrections_applied: 0` with nothing about a denial. That is fine
   * for a field nobody may ever correct, but refusing to SUBSTITUTE a dial
   * target is a new, deliberate decision and the data subject is entitled to
   * be told it was made.
   */
  rejected?: Array<{ field: string; reason: string }>;
}

/** Stable, greppable reason codes for a refused correction. */
export const CORRECTION_REJECTED_PHONE_SUBSTITUTION = 'phone_substitution_forbidden';

// ── Internal helpers ─────────────────────────────────────────────────

function getClient(supabase?: SupabaseClient): SupabaseClient {
  return supabase ?? (defaultSupabase as unknown as SupabaseClient);
}

// ── DSAR CRUD ────────────────────────────────────────────────────────

/**
 * Create a new DSAR request.
 */
export async function createDSAR(
  candidateId: string,
  requestType: DSARRequestType,
  requestedBy: string,
  notes?: string,
  metadata?: Record<string, unknown>,
  clientOverride?: SupabaseClient,
): Promise<DSARRequest | null> {
  const client = getClient(clientOverride);
  const corrId = governanceCorrelationId();

  const { data, error } = await client
    .from('data_subject_requests')
    .insert({
      candidate_id: candidateId,
      request_type: requestType,
      request_status: 'pending',
      requested_by: requestedBy,
      notes: notes ?? null,
      metadata: metadata ?? null,
    })
    .select()
    .single();

  if (error) {
    dsarLogger.error('error_unhandled' as EventName, { error_type: 'dsar_create_failed' });
    return null;
  }

  // Audit
  await recordGovernanceAudit({
    action: 'dsar_created',
    actorId: requestedBy,
    entityType: 'candidate',
    entityId: candidateId,
    details: { dsar_id: data.id, request_type: requestType },
    outcome: 'success',
    correlationId: corrId,
  }, clientOverride);

  return mapRowToDSAR(data);
}

/**
 * Get DSAR request by ID. Null means there is no such request; a failed read throws `dsar_read_failed`.
 */
export async function getDSAR(
  requestId: string,
  clientOverride?: SupabaseClient,
): Promise<DSARRequest | null> {
  const client = getClient(clientOverride);
  const data = await mustRead('dsar_read_failed', client
    .from('data_subject_requests')
    .select('*')
    .eq('id', requestId)
    .single());

  return data ? mapRowToDSAR(data) : null;
}

/**
 * List DSAR requests for a candidate. A failed read throws: an unread list is not "no requests".
 */
export async function listCandidateDSARs(
  candidateId: string,
  clientOverride?: SupabaseClient,
): Promise<DSARRequest[]> {
  const client = getClient(clientOverride);
  const data = await mustRead('dsar_list_read_failed', client
    .from('data_subject_requests')
    .select('*')
    .eq('candidate_id', candidateId)
    .order('requested_at', { ascending: false }));

  return (data ?? []).map(mapRowToDSAR);
}

/**
 * Update DSAR request status. Null means the request does not carry the new status; a failure is logged here,
 * because what the request asked for may already be done and must not be reported as undone. (After a deletion
 * there is no request left to mark: it goes with the person. That is not a failure.)
 */
export async function updateDSARStatus(
  requestId: string,
  status: DSARStatus,
  reviewedBy: string,
  rejectionReason?: string,
  clientOverride?: SupabaseClient,
): Promise<DSARRequest | null> {
  const client = getClient(clientOverride);

  const update: Record<string, unknown> = {
    request_status: status,
    reviewed_by: reviewedBy,
    reviewed_at: new Date().toISOString(),
  };

  if (status === 'fulfilled') {
    update.fulfilled_at = new Date().toISOString();
  }
  if (status === 'rejected' && rejectionReason) {
    update.rejection_reason = rejectionReason;
  }

  const { data, error } = await client
    .from('data_subject_requests')
    .update(update)
    .eq('id', requestId)
    .select()
    .single();

  if (error) {
    if (!isNoRow(error)) dsarLogger.error('db_error', { error_category: 'dsar_status_update_failed' });
    return null;
  }

  // Map status to audit action
  const actionMap: Record<DSARStatus, string> = {
    fulfilled: 'dsar_fulfilled',
    rejected: 'dsar_rejected',
    cancelled: 'dsar_cancelled',
    pending: 'dsar_created',
    in_progress: 'dsar_created',
  };

  await recordGovernanceAudit({
    action: (actionMap[status] || 'dsar_created') as any,
    actorId: reviewedBy,
    entityType: 'candidate',
    entityId: data.candidate_id,
    details: { dsar_id: requestId, status, rejection_reason: rejectionReason ?? null },
    outcome: status === 'rejected' ? 'failure' : 'success',
  }, clientOverride);

  return mapRowToDSAR(data);
}

// ── DSAR Export ──────────────────────────────────────────────────────

/**
 * Check if consent_source is sufficient for recording/outbound data.
 * job_application consent alone cannot unlock recording/outbound data.
 * Returns true only when explicit recording consent exists.
 */
export function canAccessRecordingData(consentSource: string | null): boolean {
  if (!consentSource) return false;
  // job_application consent is insufficient for recording/outbound data
  if (consentSource === 'job_application') return false;
  // Explicit recording consent sources
  return [
    'recording_consent',
    'explicit_recording',
    'voice_biometrics_consent',
    'ai_processing_consent',
  ].includes(consentSource);
}

/**
 * Project a v2 assessment's `metric_results` down to the CANDIDATE-FACING fields
 * for a DSAR export. Each stored entry is a `ScorecardMetricResult`: the model's
 * per-metric judgement plus a `metric` snapshot that embeds the recruiter's
 * internal scoring config (`instruction`, `rubric`, `weightBps`). Those are
 * scoring IP, not the data subject's own data, so they are DROPPED here — the
 * entry keeps only its score, evidence status, rationale, evidence refs, and the
 * metric's key + name.
 *
 * Non-array input (a v1 row's null, or anything malformed) passes through
 * untouched so the v1 export shape is unaffected.
 */
export function projectDsarMetricResults(metricResults: unknown): unknown {
  if (!Array.isArray(metricResults)) return metricResults;
  return metricResults.map((entry: any) => {
    const metric = entry?.metric ?? null;
    return {
      metric: metric
        ? { key: metric.key ?? null, name: metric.name ?? null }
        : null,
      score: entry?.score ?? null,
      evidenceStatus: entry?.evidenceStatus ?? null,
      rationale: entry?.rationale ?? null,
      evidenceRefs: Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : [],
    };
  });
}

/** The quoted evidence of a review: the turn and the candidate's own words, nothing else a writer may have added. */
function projectDsarHikuEvidence(evidence: unknown): Array<{ turn: number | null; quote: string | null }> {
  if (!Array.isArray(evidence)) return [];
  return evidence.map((e) => {
    const entry = (e && typeof e === 'object' ? e : {}) as { turn?: unknown; quote?: unknown };
    return {
      turn: typeof entry.turn === 'number' ? entry.turn : null,
      quote: typeof entry.quote === 'string' ? entry.quote : null,
    };
  });
}

/**
 * The per-metric findings of a review, projected to the fields the data subject is entitled to see (key, level,
 * finding, evidence) the way projectDsarMetricResults projects the scorer's results: an explicit list, so a later
 * writer cannot leak a rubric snapshot, an instruction or any other internal field into an export.
 */
function projectDsarHikuMetrics(metrics: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(metrics)) return [];
  return metrics.map((m) => {
    const entry = (m && typeof m === 'object' ? m : {}) as { key?: unknown; level?: unknown; finding?: unknown; evidence?: unknown };
    return {
      key: typeof entry.key === 'string' ? entry.key : null,
      level: typeof entry.level === 'number' ? entry.level : null,
      finding: typeof entry.finding === 'string' ? entry.finding : null,
      evidence: projectDsarHikuEvidence(entry.evidence),
    };
  });
}

/** The inputs a review's confidence was worked out from: plain values only (numbers, flags, short words), no nesting. */
function projectDsarHikuConfidenceBasis(basis: unknown): Record<string, number | boolean | string | null> {
  const out: Record<string, number | boolean | string | null> = {};
  if (!basis || typeof basis !== 'object' || Array.isArray(basis)) return out;
  for (const [key, value] of Object.entries(basis as Record<string, unknown>).slice(0, 24)) {
    if (!/^[a-z][a-z0-9_]{0,48}$/.test(key)) continue;
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value;
    else if (typeof value === 'string' && value.length <= 120) out[key] = value;
  }
  return out;
}

/**
 * Ask Hiku's own reviews of a candidate's calls with their criteria (0229), for the export. Every row of the
 * candidate, current and superseded (an erasure takes them all through the candidate key). A table that does not
 * exist yet (the migration applies after the API is deployed) reads as none; any other failure fails the
 * export, because a data-subject export must be complete.
 */
async function listCandidateHikuReviews(candidateId: string, client: SupabaseClient): Promise<Record<string, unknown>[]> {
  const missing = (code: unknown): boolean => code === '42P01' || code === 'PGRST205';
  const { data: reviews, error } = await client
    .from('hiku_candidate_reviews')
    .select('*')
    .eq('candidate_id', candidateId)
    .order('created_at', { ascending: false });
  if (error) {
    if (missing((error as { code?: unknown }).code)) return [];
    throw new Error('dsar_hiku_reviews_read_failed');
  }
  const rows = (reviews ?? []) as Array<Record<string, any>>;
  if (rows.length === 0) return [];
  // One candidate's reviews, superseded ones included: read their criteria in id batches (lib/id-batches.ts).
  const criteria: Array<Record<string, any>> = [];
  for (const chunk of chunkIds(rows.map((r) => String(r.id)))) {
    const { data, error: criteriaError } = await client.from('hiku_review_criteria').select('*').in('review_id', chunk);
    if (criteriaError) throw new Error('dsar_hiku_reviews_read_failed');
    criteria.push(...((data ?? []) as Array<Record<string, any>>));
  }
  const byReview = new Map<string, Array<Record<string, unknown>>>();
  for (const k of criteria) {
    const list = byReview.get(k.review_id) ?? [];
    list.push({
      criterion_key: k.criterion_key,
      label: k.label,
      result: k.result,
      finding: k.finding,
      evidence: projectDsarHikuEvidence(k.evidence),
      confidence: k.confidence,
    });
    byReview.set(k.review_id, list);
  }
  return rows.map((r) => ({
    id: r.id,
    session_id: r.session_id,
    assessment_id: r.assessment_id,
    assessment_revision: r.assessment_revision,
    packet_version: r.packet_version,
    verdict: r.verdict,
    scorer_recommendation: r.scorer_recommendation,
    agreement: r.agreement,
    confidence: r.confidence,
    confidence_basis: projectDsarHikuConfidenceBasis(r.confidence_basis),
    metrics: projectDsarHikuMetrics(r.metrics),
    criteria_seen: Array.isArray(r.criteria_seen) ? r.criteria_seen.filter((x: unknown) => typeof x === 'string') : [],
    summary: r.summary,
    quotes_dropped: r.quotes_dropped,
    injection_seen: r.injection_seen,
    blind: r.blind,
    created_at: r.created_at,
    superseded_at: r.superseded_at,
    criteria: byReview.get(r.id) ?? [],
    // Excluded: requested_by, conversation_id, run_id, cost_usd, the packet and prompt hashes, model and effort
    // (internal audit of how the review was made, not the data subject's data). metrics, confidence_basis and the
    // evidence are projected through explicit field lists above.
  }));
}

/**
 * The review priority rows of a candidate (0244), for the export: every column, current, superseded and frozen
 * rows alike (an erasure takes them all through the candidate key's cascade). Bounded: one candidate's rows. A
 * table that does not exist yet reads as none; any other failure fails the export.
 */
async function listCandidateTaPriorities(candidateId: string, client: SupabaseClient): Promise<Record<string, unknown>[]> {
  const missing = (code: unknown): boolean => code === '42P01' || code === 'PGRST205';
  const { data, error } = await client
    .from('candidate_ta_priorities')
    .select('*')
    .eq('candidate_id', candidateId)
    .order('created_at', { ascending: false });
  if (error) {
    if (missing((error as { code?: unknown }).code)) return [];
    throw new Error('dsar_ta_priorities_read_failed');
  }
  return (data ?? []) as Record<string, unknown>[];
}

/**
 * The accent listening rows of a candidate (0245), for the export: every column, every model version, claim-only
 * rows included (an erasure takes them all through the candidate key's cascade). Bounded: one candidate's rows. A
 * table that does not exist yet reads as none; any other failure fails the export.
 */
async function listCandidateAccentScores(candidateId: string, client: SupabaseClient): Promise<Record<string, unknown>[]> {
  const missing = (code: unknown): boolean => code === '42P01' || code === 'PGRST205';
  const { data, error } = await client
    .from('candidate_accent_scores')
    .select('*')
    .eq('candidate_id', candidateId)
    .order('created_at', { ascending: false });
  if (error) {
    if (missing((error as { code?: unknown }).code)) return [];
    throw new Error('dsar_accent_scores_read_failed');
  }
  return (data ?? []) as Record<string, unknown>[];
}

/** Far more turns than 100 calls can hold; past it the export fails instead of leaving some out. */
const TRANSCRIPT_PAGES_PER_BATCH = 100;

/**
 * Every transcript turn of these sessions, oldest first. A turn hangs on its session, not on the candidate, and a
 * person's turns can be more than PostgREST answers at once, so the read goes by session ids and by pages.
 */
async function listTranscriptTurns(sessionIds: string[], client: SupabaseClient): Promise<Record<string, any>[]> {
  const turns: Record<string, any>[] = [];
  for (const chunk of chunkIds(sessionIds)) {
    const read = await readAllPages<Record<string, any>>((from, to) => client
      .from('transcript_turns')
      .select('*')
      .in('session_id', chunk)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to), TRANSCRIPT_PAGES_PER_BATCH);
    if (!read.ok) throw new Error('dsar_transcripts_read_failed');
    turns.push(...read.rows);
  }
  return turns.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

/**
 * Export all candidate data for DSAR.
 * Respects consent boundaries: recording/outbound data is only included
 * when explicit recording consent exists (not job_application alone).
 *
 * Complete or nothing: a part that cannot be read throws, so the person never gets a file with a part missing, and
 * the request is not marked fulfilled. `exportedBy` is the person who runs it, for the record; without one the
 * person who opened the request stands there.
 */
export async function exportDSAR(
  dsarId: string,
  clientOverride?: SupabaseClient,
  exportedBy?: string,
): Promise<DSARExportResult | null> {
  const client = getClient(clientOverride);

  // Get the DSAR request
  const dsar = await getDSAR(dsarId, client);
  if (!dsar) return null;

  // Mark as in_progress. Only an open request: a fulfilled one is exported again when somebody opens it, and
  // stays fulfilled. The mark is for the reader of the list, so a failed one is only logged.
  await tryWrite('dsar_in_progress_mark', client
    .from('data_subject_requests')
    .update({ request_status: 'in_progress' })
    .eq('id', dsarId)
    .eq('request_status', 'pending'));

  // Fetch candidate data
  const candidate = await mustRead('dsar_candidate_read_failed', client
    .from('candidates')
    .select('*')
    .eq('id', dsar.candidateId)
    .single());

  if (!candidate) return null;

  // Determine if recording data can be included
  const consentSource = (candidate.consent_source as string | null) ?? null;
  const recordingDataIncluded = canAccessRecordingData(consentSource);

  // Fetch related data
  const sessions = await mustRead('dsar_sessions_read_failed', client
    .from('call_sessions')
    .select('*')
    .eq('candidate_id', dsar.candidateId)
    .order('started_at', { ascending: false }));

  const assessments = await mustRead('dsar_assessments_read_failed', client
    .from('assessments')
    .select('*')
    .eq('candidate_id', dsar.candidateId)
    .order('created_at', { ascending: false }));

  const transcripts = await listTranscriptTurns((sessions ?? []).map((s: any) => String(s.id)), client);

  // The resume hangs on candidates.resume_id only, as in the deletion below.
  const resumes = candidate.resume_id
    ? await mustRead('dsar_resume_read_failed', client.from('resumes').select('*').eq('id', candidate.resume_id))
    : [];

  // Recordings — only included when consent permits
  let recordings: Record<string, unknown>[] = [];
  if (recordingDataIncluded && sessions) {
    const sessionIds = sessions.map((s: any) => s.id);
    if (sessionIds.length > 0) {
      const recData = await mustRead('dsar_recordings_read_failed', client
        .from('call_sessions')
        .select('id, recording_object_key, mode, started_at, ended_at, duration_sec')
        .in('id', sessionIds)
        .not('recording_object_key', 'is', null));
      recordings = (recData ?? []).map((r: any) => ({
        sessionId: r.id,
        mode: r.mode,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        durationSec: r.duration_sec,
        // No signed URL — metadata only per data-minimization
        storageKeyPrefix: r.recording_object_key?.split('/').slice(0, -1).join('/') ?? null,
      }));
    }
  }

  // R1 interview recordings: metadata only (the audited staff playback route is the way to view one).
  const r1Recordings = await listCandidateR1Recordings(dsar.candidateId, client);

  // Ask Hiku's own reviews (0229): an opinion stored about the person belongs in their access request.
  const hikuReviews = await listCandidateHikuReviews(dsar.candidateId, client);

  // The review priority (0244): the band stored about the person belongs in their access request too.
  const taPriorities = await listCandidateTaPriorities(dsar.candidateId, client);

  // The accent listening results (0245): an opinion stored about the person belongs in their access request too.
  const accentScores = await listCandidateAccentScores(dsar.candidateId, client);

  // Build export payload (PII stripped from internal IDs, no tokens/secrets)
  const result: DSARExportResult = {
    requestId: dsarId,
    candidate: {
      id: candidate.id,
      name: candidate.name,
      email: candidate.email,
      phone_e164: candidate.phone_e164,
      skills: candidate.skills,
      experience_years: candidate.experience_years,
      status: candidate.status,
      role_id: candidate.role_id,
      consent_source: candidate.consent_source,
      consent_at: candidate.consent_at,
      created_at: candidate.created_at,
      // Excluded: parsed (contains resume PII - redacted in export)
      // Excluded: phone_raw (normalized E.164 provided instead)
      // Excluded: internal notes or internal status transitions
    },
    sessions: (sessions ?? []).map((s: any) => ({
      id: s.id,
      mode: s.mode,
      status: s.status,
      started_at: s.started_at,
      ended_at: s.ended_at,
      duration_sec: s.duration_sec,
      // Excluded: recording_object_key (internal reference)
      // Excluded: external_call_id (internal telephony reference)
    })),
    assessments: (assessments ?? []).map((a: any) => ({
      id: a.id,
      overall_score: a.overall_score,
      recommendation: a.recommendation,
      summary: a.summary,
      created_at: a.created_at,
      // v2 scorecard fields (Phase 6): a data-subject export must be complete for
      // schema_version=2 assessments, whose scores live in these columns rather
      // than in the v1 overall_score/recommendation/summary shape. Left as-is for
      // v1 rows (schema_version=1, revision=1, weighted_score_5/metric_results
      // null, scoring_status defaulted 'complete'), so the v1 export is intact.
      schema_version: a.schema_version,
      revision: a.revision,
      weighted_score_5: a.weighted_score_5,
      scoring_status: a.scoring_status,
      // metric_results IS the data subject's own per-metric scoring, so the
      // candidate-facing judgement is included — but the embedded `metric`
      // snapshot carries the recruiter's INTERNAL scoring IP (instruction,
      // rubric, weightBps). That is not the data subject's data and must not leak
      // to a candidate-owner via a DSAR export, so each entry is projected down
      // to candidate-facing fields only: the score, the evidence status, the
      // rationale, the evidence refs, and just the metric's key + name.
      metric_results: projectDsarMetricResults(a.metric_results),
      // Excluded: full assessment JSON if it contains internal notes
      // Excluded: metric.instruction / metric.rubric / metric.weightBps (internal
      //           recruiter scoring config)
    })),
    transcripts: transcripts.map((t: any) => ({
      session_id: t.session_id,
      speaker: t.speaker,
      text: t.text,
      turn_index: t.turn_index,
      created_at: t.created_at,
    })),
    resumes: (resumes ?? []).map((r: any) => ({
      id: r.id,
      file_name: r.file_name,
      mime_type: r.mime_type,
      created_at: r.created_at,
      // Excluded: file_path (internal). The full text IS the candidate's data, so it is included;
      // the route hands it to admins only (redactDSARExport).
      text_extracted: r.text_extracted,
    })),
    recordings,
    ...(r1Recordings.length > 0 ? { r1_recordings: r1Recordings } : {}),
    ...(hikuReviews.length > 0 ? { hiku_reviews: hikuReviews } : {}),
    ...(taPriorities.length > 0 ? { ta_priorities: taPriorities } : {}),
    ...(accentScores.length > 0 ? { accent_scores: accentScores } : {}),
    recordingDataIncluded,
    exportedAt: new Date().toISOString(),
  };

  // Update DSAR as fulfilled. The reviewer is a person's id (the column takes nothing else), and a request that
  // is already fulfilled keeps its date.
  if (dsar.requestStatus !== 'fulfilled') await updateDSARStatus(dsarId, 'fulfilled', exportedBy ?? dsar.requestedBy, undefined, client);

  // Audit
  await recordGovernanceAudit({
    action: 'data_exported',
    actorId: exportedBy ?? dsar.requestedBy,
    entityType: 'candidate',
    entityId: dsar.candidateId,
    // The words of the calls are in every export; the consent decides about the recording files only.
    details: { dsar_id: dsarId, recording_data_included: recordingDataIncluded, call_words_included: true },
    outcome: 'success',
  }, clientOverride);

  return result;
}

// ── DSAR Delete (Erasure / Right to be Forgotten) ────────────────────

/**
 * Execute a DSAR data deletion request.
 * Checks legal holds before proceeding. If any active hold exists,
 * deletion is blocked and the attempt is audited.
 *
 * Fails closed: a check that cannot be read, a record this routine cannot delete, or a step that fails
 * stops the deletion. The request then stays in progress with a failure audit entry (stage and code),
 * is never marked fulfilled, and can be run again: every step is safe to repeat.
 *
 * Negative: legal hold refuses deletion with audit trail.
 */
export async function deleteDSAR(
  dsarId: string,
  actorId: string,
  clientOverride?: SupabaseClient,
): Promise<DSARDeleteResult> {
  const client = getClient(clientOverride);
  const corrId = governanceCorrelationId();

  // Get the DSAR request
  const dsar = await getDSAR(dsarId, client);
  if (!dsar) {
    return {
      success: false,
      deletedEntities: [],
      blockedByLegalHolds: [],
      auditEntryId: null,
    };
  }

  if (dsar.requestType !== 'delete') {
    return {
      success: false,
      deletedEntities: [],
      blockedByLegalHolds: [],
      auditEntryId: null,
    };
  }

  // A closed request deletes nobody (the Ashby erasure list below refuses it too, but only after other steps ran).
  if (dsar.requestStatus === 'rejected' || dsar.requestStatus === 'cancelled') {
    return {
      success: false,
      deletedEntities: [],
      blockedByLegalHolds: [],
      auditEntryId: null,
      failure: { stage: 'request', code: ERASURE_REQUEST_CLOSED },
    };
  }

  const candidateId = dsar.candidateId;
  const deletedEntities: string[] = [];

  /** True once the hold check has run and found nothing: an older "blocked by a hold" mark is then out of date. */
  let noHolds = false;

  /** What the do-not-call list said for this person; null until it was asked. Never the number. */
  let doNotCall: DoNotCall | null = null;

  /** The one way to stop: the request stays in progress, the failure is audited, nothing after it runs. */
  const stopErasure = async (
    stage: string,
    code: string,
    note: string,
    extra: Record<string, unknown> = {},
  ): Promise<DSARDeleteResult> => {
    const { error } = await client
      .from('data_subject_requests')
      // fulfilled_at goes too: the table refuses it on any status but 'fulfilled'.
      .update({
        request_status: 'in_progress',
        fulfilled_at: null,
        notes: `${note} (${code})`,
        ...(noHolds ? { legal_hold_blocked: false } : {}),
      })
      .eq('id', dsarId)
      // Somebody may have rejected or cancelled the request while this ran: that decision stays.
      .in('request_status', ['pending', 'in_progress', 'fulfilled']);
    if (error) dsarLogger.error('error_unhandled' as EventName, { error_type: 'dsar_status_update_failed' });
    await recordGovernanceAudit({
      action: 'data_deleted',
      actorId,
      entityType: 'candidate',
      entityId: candidateId,
      details: { dsar_id: dsarId, stage, code, ...(doNotCall ? { do_not_call: doNotCall } : {}), ...extra },
      outcome: 'failure',
      correlationId: corrId,
    }, clientOverride);
    return { success: false, deletedEntities, blockedByLegalHolds: [], auditEntryId: null, failure: { stage, code }, ...(doNotCall ? { doNotCall } : {}) };
  };

  // Step 0: No new phone calls (owner decision, 29 December 2026: every deleted person goes on the do-not-call
  // list). Before everything else, so it also holds when a legal hold or a record HIKU cannot delete yet stops the
  // rest: somebody asked for this person to be forgotten. Every call is admitted against this list, by the hash of
  // the number and by the candidate. A call that was admitted a moment ago can still go out: nothing checks again.
  // Once the candidate row is gone the entry holds the hash and no person, so the same line stays blocked when the
  // person comes back from Ashby or applies again, until an admin lifts it (DELETE /api/phone/suppressions/:id).
  const { data: blocked, error: blockErr } = await client.rpc('suppress_candidate_phone', {
    p_candidate_id: candidateId, p_reason: 'operator', p_source: 'operator', p_actor_id: actorId,
  });
  const block = blocked as { status?: unknown; already_suppressed?: unknown } | null;
  if (blockErr) return stopErasure('do_not_call', 'do_not_call_write_error', 'Deletion not started');
  // `phone_absent`: there is no number that could be called.
  if (block?.status !== 'ok' && block?.status !== 'phone_absent') {
    return stopErasure('do_not_call', 'do_not_call_refused', 'Deletion not started');
  }
  doNotCall = block.status === 'phone_absent' ? 'no_number' : block.already_suppressed === true ? 'already_listed' : 'added';

  // Step 1: Read what the holds below can name, and the resume (it hangs on candidates.resume_id only).
  const { data: sessions, error: sessionListErr } = await client
    .from('call_sessions')
    .select('id, recording_object_key')
    .eq('candidate_id', candidateId);
  if (sessionListErr || !sessions) return stopErasure('session_list', 'session_list_read_error', 'Deletion not started');
  const sessionIds = sessions.map((s: any) => s.id as string);

  const { data: assessmentRows, error: assessmentListErr } = await client
    .from('assessments')
    .select('id')
    .eq('candidate_id', candidateId);
  if (assessmentListErr || !assessmentRows) return stopErasure('assessment_list', 'assessment_list_read_error', 'Deletion not started');

  const { data: candidateRow, error: candidateReadErr } = await client
    .from('candidates')
    .select('resume_id')
    .eq('id', candidateId)
    .maybeSingle();
  if (candidateReadErr) return stopErasure('candidate_read', 'candidate_read_error', 'Deletion not started');
  const resumeId = (candidateRow as { resume_id?: string | null } | null)?.resume_id ?? null;

  let resumeFile = false;
  if (resumeId) {
    const { data: resumeRow, error: resumeReadErr } = await client.from('resumes').select('file_path').eq('id', resumeId).maybeSingle();
    if (resumeReadErr) return stopErasure('resume_read', 'resume_read_error', 'Deletion not started');
    resumeFile = Boolean((resumeRow as { file_path?: string | null } | null)?.file_path);
  }

  // Step 2: Check legal holds on everything this routine deletes. A transcript and a recording are held under
  // their session's id, and the hold counts whether or not a file is stored under that session.
  const holdable: Array<[LegalHold['entityType'], string]> = [
    ['candidate', candidateId],
    ...sessionIds.flatMap((id): Array<[LegalHold['entityType'], string]> => [['session', id], ['transcript', id], ['recording', id]]),
    ...assessmentRows.map((a: any): [LegalHold['entityType'], string] => ['assessment', a.id]),
    ...(resumeId ? [['resume', resumeId] as [LegalHold['entityType'], string]] : []),
  ];
  const allHolds: LegalHold[] = [];
  try {
    for (const [entityType, entityId] of holdable) allHolds.push(...await getActiveLegalHolds(entityType, entityId, client));
  } catch {
    // Not knowing is not "no hold".
    return stopErasure('legal_holds', 'legal_hold_check_error', 'Deletion not started');
  }

  if (allHolds.length > 0) {
    // Mark DSAR as blocked. The answer and the audit entry below say it too, so a failed mark is only logged.
    await tryWrite('dsar_blocked_mark', client
      .from('data_subject_requests')
      .update({
        legal_hold_blocked: true,
        request_status: 'pending',
        fulfilled_at: null,
        notes: `Deletion blocked by ${allHolds.length} active legal hold(s)`,
      })
      .eq('id', dsarId));

    // Audit the block
    await recordGovernanceAudit({
      action: 'erasure_blocked_legal_hold',
      actorId,
      entityType: 'candidate',
      entityId: candidateId,
      details: {
        dsar_id: dsarId,
        // Ids only, and not more than fit: an audit entry over 4 KB is refused. The reasons are on the holds.
        hold_count: allHolds.length,
        hold_ids: allHolds.slice(0, 40).map(h => h.id),
        session_blocks: [...new Set(allHolds.filter(h => h.entityType === 'session').map(h => h.entityId))].slice(0, 40),
        do_not_call: doNotCall,
      },
      outcome: 'blocked',
      correlationId: corrId,
    }, clientOverride);

    return {
      success: false,
      deletedEntities: [],
      blockedByLegalHolds: allHolds,
      auditEntryId: null,
      doNotCall,
    };
  }

  noHolds = true;

  // An erasure exception protects its record like a hold does.
  const protectable = new Set(holdable.map(([entityType, entityId]) => `${entityType}:${entityId}`));
  for (const chunk of chunkIds([...new Set(holdable.map(([, entityId]) => entityId))])) {
    const { data, error } = await client.from('erasure_exceptions').select('entity_type, entity_id').in('entity_id', chunk).is('revoked_at', null);
    if (error || !data) return stopErasure('erasure_exceptions', 'erasure_exception_check_error', 'Deletion not started');
    if (data.some((e: any) => protectable.has(`${e.entity_type}:${e.entity_id}`))) {
      return stopErasure('erasure_exceptions', ERASURE_EXCEPTION_ACTIVE, 'Deletion not possible, nothing was deleted in this run');
    }
  }

  // Step 3: Records this routine cannot delete. Found now, not by a foreign key after half the person is gone.
  const undeletable: string[] = [];
  for (const table of UNDELETABLE_TABLES) {
    const filters: Array<[string, string[]]> = [['candidate_id', [candidateId]]];
    if (table === 'reconciliation_log') filters.push(...chunkIds(sessionIds).map((chunk): [string, string[]] => ['session_id', chunk]));
    for (const [column, chunk] of filters) {
      const { data, error } = await client.from(table).select('id').in(column, chunk).limit(1);
      if (error || !data) return stopErasure('undeletable_records', 'undeletable_records_check_error', 'Deletion not started');
      if (data.length > 0 && !undeletable.includes(table)) undeletable.push(table);
    }
  }
  if (undeletable.length > 0) {
    return stopErasure('undeletable_records', ERASURE_UNDELETABLE_RECORDS, 'Deletion not possible yet, nothing was deleted in this run', { tables: undeletable });
  }

  // A stored file is only known by the row that names it, and this routine does not remove files. Deleting the row
  // would leave a file nobody can find again, so the person stays whole until the file is gone. (R1 interview
  // recordings have their own table and are erased below.)
  const sessionsWithFile = sessions.filter((s: any) => Boolean(s.recording_object_key)).length;
  if (resumeFile || sessionsWithFile > 0) {
    return stopErasure('stored_files', ERASURE_STORED_FILES, 'Deletion not possible yet, nothing was deleted in this run',
      { resume_file: resumeFile, recordings: sessionsWithFile });
  }

  // No blocks — proceed with cascade deletion

  // R1 interview recordings (R1-REC). The objects in R2 are erased and VERIFIED gone before any row
  // below is deleted, because the rows are the only index of those objects. A legal hold on a recording
  // blocks like the gates above; any other failure returns before a single row is deleted and the
  // request is NOT marked fulfilled (it stays in progress, with a failure audit, until a retry succeeds).
  const r1Erase = await eraseCandidateR1Recordings(candidateId, client, { actorId });
  if (!r1Erase.ok && r1Erase.kind === 'blocked') {
    await tryWrite('dsar_blocked_mark', client
      .from('data_subject_requests')
      .update({
        legal_hold_blocked: true,
        request_status: 'pending',
        fulfilled_at: null,
        notes: `Deletion blocked by ${r1Erase.holds.length} active legal hold(s)`,
      })
      .eq('id', dsarId));
    await recordGovernanceAudit({
      action: 'erasure_blocked_legal_hold',
      actorId,
      entityType: 'candidate',
      entityId: candidateId,
      details: { dsar_id: dsarId, stage: 'r1_recordings', hold_ids: r1Erase.holds.map(h => h.id), do_not_call: doNotCall },
      outcome: 'blocked',
      correlationId: corrId,
    }, clientOverride);
    return {
      success: false,
      deletedEntities: [],
      blockedByLegalHolds: r1Erase.holds,
      auditEntryId: null,
      doNotCall,
    };
  }
  if (!r1Erase.ok) return stopErasure('r1_recordings', r1Erase.code, 'R1 recording erasure incomplete');
  for (const r1SessionId of r1Erase.erased) deletedEntities.push(`r1_recording:${r1SessionId}`);

  // Terminate the candidate's live Ashby links (ADR-0018), before the first row goes. A live link is what
  // `runImport` and the phone-parsing profile sweep act on: left open, a run that stops halfway could be
  // followed by a new import or phone screening for a half-deleted person, and the Ashby record would
  // re-create the person afterwards. It must also run before the candidate delete because `candidate_id` is
  // `on delete set null`: then nothing ties the link to this person any more. A link already terminal keeps
  // its state. A failure returns before a row is deleted, like the R1 step, and a retry is safe.
  const { data: terminatedLinks, error: linkErr } = await client
    .from('ashby_application_links')
    .update({
      terminal_state: 'deleted',
      terminal_reason: 'subject_erasure',
      updated_at: new Date().toISOString(),
    })
    .eq('candidate_id', candidateId)
    .is('terminal_state', null)
    .select('id');
  if (linkErr) return stopErasure('ashby_links', 'ashby_link_terminate_error', 'Ashby link termination incomplete');
  deletedEntities.push(`ashby_link_terminated:${(terminatedLinks ?? []).length}`);

  // Delete transcripts (a turn belongs to a session, not to the candidate)
  for (const chunk of chunkIds(sessionIds)) {
    const { error: transcriptErr } = await client
      .from('transcript_turns')
      .delete()
      .in('session_id', chunk);
    if (transcriptErr) return stopErasure('transcripts', 'transcript_delete_error', 'Transcript step incomplete');
  }
  deletedEntities.push(`transcript:${candidateId}`);

  // Delete assessments
  const { error: assessmentErr } = await client
    .from('assessments')
    .delete()
    .eq('candidate_id', candidateId);
  if (assessmentErr) return stopErasure('assessments', 'assessment_delete_error', 'Assessment step incomplete');
  deletedEntities.push(`assessment:${candidateId}`);

  // Delete invites
  const { error: inviteErr } = await client
    .from('candidate_invites')
    .delete()
    .eq('candidate_id', candidateId);
  if (inviteErr) return stopErasure('invites', 'invite_delete_error', 'Invite step incomplete');
  deletedEntities.push(`invite:${candidateId}`);

  // Delete sessions
  const { error: sessionErr } = await client
    .from('call_sessions')
    .delete()
    .eq('candidate_id', candidateId);
  if (sessionErr) return stopErasure('sessions', 'session_delete_error', 'Session step incomplete');
  deletedEntities.push(`session:${candidateId}`);

  // Delete resume (the id was read above; deleting the row sets candidates.resume_id to null)
  if (resumeId) {
    const { error: resumeErr } = await client
      .from('resumes')
      .delete()
      .eq('id', resumeId);
    if (resumeErr) return stopErasure('resume', 'resume_delete_error', 'Resume step incomplete');
  }
  deletedEntities.push(`resume:${candidateId}`);

  // List EVERY Ashby link of the person, live or already terminal (M031, migration 0140). After the
  // candidate delete nothing else marks a link that was already terminal as an erased person's: it
  // keeps its own terminal_reason, `candidate_id` is set to null and the request row goes with the
  // candidate (ON DELETE CASCADE). The business-impact read model leaves a listed link out of every
  // figure and list. The function writes only that list, and lists only while this person has a
  // deletion request. Like the step above, a failure or refusal returns BEFORE the candidate delete,
  // with the request in progress and a failure audit, until a retry succeeds (the list is idempotent).
  const { data: listedLinks, error: listErr } = await client.rpc('mark_ashby_application_links_erased', {
    p_candidate_id: candidateId,
  });
  const listAnswer = listedLinks as { status?: unknown; listed?: unknown } | null;
  if (listErr || listAnswer?.status !== 'ok') {
    const code = listErr ? 'ashby_erasure_list_error' : 'ashby_erasure_list_refused';
    return stopErasure('ashby_erasure_list', code, 'Ashby erasure list incomplete');
  }
  const listedCount = typeof listAnswer.listed === 'number' ? listAnswer.listed : 0;
  deletedEntities.push(`ashby_link_erasure_listed:${listedCount}`);

  // R71: the Ask Hiku change log keeps its rows but loses this person's name and text (0203): by HIKU
  // candidate id, and by each Ashby candidate id this person was imported under. Before the candidate delete,
  // while the links still name them. Fail-closed like the steps above: the request stays in progress with a
  // failure audit, and the erasure stops here until a retry succeeds (the blanking is idempotent).
  const changeLogFailed = (code: string): Promise<DSARDeleteResult> =>
    stopErasure('hiku_change_log_erasure', code, 'Ask Hiku change log erasure incomplete');
  const { data: ashbyRows, error: ashbyErr } = await client
    .from('ashby_application_links')
    .select('external_candidate_id')
    .eq('candidate_id', candidateId);
  if (ashbyErr) return changeLogFailed('hiku_change_log_links_error');
  const ashbyIds = [...new Set(((ashbyRows ?? []) as Array<{ external_candidate_id: string | null }>).map((r) => r.external_candidate_id).filter((x): x is string => typeof x === 'string'))];
  let changeLogErased = 0;
  for (const ashbyId of [null, ...ashbyIds]) {
    const { data: erased, error: eraseErr } = await client.rpc('hiku_change_log_erase_candidate', { p_candidate_id: candidateId, p_ashby_candidate_id: ashbyId });
    if (eraseErr) return changeLogFailed('hiku_change_log_erase_error');
    changeLogErased += typeof erased === 'number' ? erased : 0;
  }
  deletedEntities.push(`hiku_change_log_erased:${changeLogErased}`);

  // 0220 (Ask Hiku continuous runs): a stored CLI session may know the person by things that carry no HIKU id
  // (an Ashby read, a name in a note), so EVERY stored session goes, and a run in progress stores none afterwards
  // (the erasure epoch). Chats rebuild from their messages. Fails closed like the change log. A missing function
  // means 0220 is not applied yet, so its tables do not exist and no session can hold the person: 0, not a failure.
  const { data: sessionsErased, error: hikuSessionErr } = await client.rpc('hiku_sessions_erase_all');
  const hikuSessionErrCode = (hikuSessionErr as { code?: string } | null)?.code;
  if (hikuSessionErr && hikuSessionErrCode !== 'PGRST202' && hikuSessionErrCode !== '42883') return changeLogFailed('hiku_session_erase_error');
  deletedEntities.push(`hiku_sessions_erased:${typeof sessionsErased === 'number' ? sessionsErased : 0}`);

  // 0241 (Ask Hiku pasted pictures): a pasted screenshot may show the person, and a picture cannot be selected by person
  // (it carries no HIKU id), so, as with the sessions above, EVERY stored picture goes. A message whose picture is gone
  // shows "This picture is no longer available". Fails closed like the sessions. A missing function means 0241 is not
  // applied yet, so no picture exists: 0, not a failure.
  const { data: picturesErased, error: hikuPictureErr } = await client.rpc('hiku_pictures_erase_all');
  const hikuPictureErrCode = (hikuPictureErr as { code?: string } | null)?.code;
  if (hikuPictureErr && hikuPictureErrCode !== 'PGRST202' && hikuPictureErrCode !== '42883') return changeLogFailed('hiku_picture_erase_error');
  deletedEntities.push(`hiku_pictures_erased:${typeof picturesErased === 'number' ? picturesErased : 0}`);

  // Finally, delete the candidate
  const { error: candidateErr } = await client
    .from('candidates')
    .delete()
    .eq('id', candidateId);
  if (candidateErr) return stopErasure('candidate', 'candidate_delete_error', 'Candidate step incomplete');
  deletedEntities.push(`candidate:${candidateId}`);

  // Mark DSAR as fulfilled
  await updateDSARStatus(dsarId, 'fulfilled', actorId, undefined, client);

  // Audit
  await recordGovernanceAudit({
    action: 'data_deleted',
    actorId,
    entityType: 'candidate',
    entityId: candidateId,
    details: {
      dsar_id: dsarId,
      deleted_entities: deletedEntities,
      cascade_count: deletedEntities.length,
      do_not_call: doNotCall,
    },
    outcome: 'success',
    correlationId: corrId,
  }, clientOverride);

  return {
    success: true,
    deletedEntities,
    blockedByLegalHolds: [],
    auditEntryId: null,
  };
}

// ── DSAR Correct (Rectification) ─────────────────────────────────────

/**
 * Define which candidate fields are correctable via DSAR.
 * Audit-related, governance, and internal tracking fields are NEVER correctable.
 */
const CORRECTABLE_FIELDS = new Set([
  'name', 'email', 'phone_raw', 'phone_e164',
  'skills', 'experience_years', 'status',
]);

/**
 * DSAR CORRECTION MAY ONLY REMOVE DIALABILITY, NEVER CREATE IT.
 *
 * `phone_e164`/`phone_valid` are the admission door of the outbound phone
 * screener. The approved SOURCES for a dialable number are exactly three:
 *
 *  - the resume structurer;
 *  - HR verification (`verify_candidate_phone`: admin only, strict format
 *    checked at the SQL boundary, audited);
 *  - the Ashby candidate profile (ADR-0018: applied once, never over a valid
 *    number, and refused under a DSAR hold).
 *
 * There is no other admin entry, no enrichment and no manual fallback. A
 * rectification endpoint that accepted an arbitrary string into `phone_e164`
 * would be a fourth, unvalidated source, reachable by any interviewer, and it
 * would also destroy the invariant the opt-out suppression depends on:
 * `apply_phone_event` digests `phone_e164` with NO format check, so a
 * non-strict value stored here writes a suppression that admission — which
 * digests only strict values — can never match.
 *
 * So corrections are filtered through {@link applyPhoneCorrection}:
 *
 *  - `phone_e164` may be corrected ONLY to null/empty. Erasure is a genuine
 *    rectification outcome ("do not call me on this"); substitution is a new
 *    dial target and is rejected like an uncorrectable field.
 *  - `phone_raw` stays freely correctable — it is a text record and nothing
 *    dials it — but correcting it CLEARS `phone_e164`/`phone_valid`. If the
 *    number of record just changed, the number we previously believed dialable
 *    is no longer trusted, and continuing to dial the old one while displaying
 *    the new one is the worst available outcome.
 *
 * `phone_valid` is not in CORRECTABLE_FIELDS and is never settable directly;
 * it is written here only as the derived companion of `phone_e164`.
 */
function isErasure(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/**
 * Decide the candidate-column writes for one phone correction.
 *
 * Returns `null` when the correction must be REJECTED (a substitution into
 * `phone_e164`), and otherwise the exact set of columns to write.
 */
export function applyPhoneCorrection(
  field: 'phone_raw' | 'phone_e164',
  value: unknown,
): Record<string, unknown> | null {
  if (field === 'phone_e164') {
    if (!isErasure(value)) return null;
    return { phone_e164: null, phone_valid: false };
  }
  // phone_raw — the text of record changes; dialability is withdrawn with it.
  return {
    phone_raw: isErasure(value) ? null : value,
    phone_e164: null,
    phone_valid: false,
  };
}

/**
 * Fields that are NEVER correctable via DSAR (governance/audit protection).
 */
const NEVER_CORRECTABLE_FIELDS = new Set([
  'id', 'created_at', 'updated_at', 'owner_id',
  'consent_source', 'consent_at',
  'resume_id', 'role_id', 'parsed',
  'ats_external_id', 'ats_source',
]);

/**
 * Apply corrections to candidate data as part of a DSAR rectification request.
 *
 * Negative: never allows correction of audit log or governance data.
 * Negative: legal hold does not block corrections (only blocks deletion).
 */
export async function correctDSAR(
  dsarId: string,
  corrections: Array<{ field: string; value: unknown }>,
  actorId: string,
  clientOverride?: SupabaseClient,
): Promise<DSARCorrectResult> {
  const client = getClient(clientOverride);
  const corrId = governanceCorrelationId();

  // Get the DSAR request
  const dsar = await getDSAR(dsarId, client);
  if (!dsar || dsar.requestType !== 'correct') {
    return { success: false, corrections: [] };
  }

  const candidateId = dsar.candidateId;

  // Fetch current candidate data
  const candidate = await mustRead('dsar_candidate_read_failed', client
    .from('candidates')
    .select('*')
    .eq('id', candidateId)
    .single());

  if (!candidate) {
    return { success: false, corrections: [] };
  }

  // Validate and apply corrections
  const applied: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
  const rejected: Array<{ field: string; reason: string }> = [];
  const updates: Record<string, unknown> = {};

  for (const correction of corrections) {
    // Reject uncorrectable fields
    if (NEVER_CORRECTABLE_FIELDS.has(correction.field)) continue;
    if (!CORRECTABLE_FIELDS.has(correction.field)) continue;

    const oldValue = (candidate as Record<string, unknown>)[correction.field];

    // Skip no-op corrections
    if (oldValue === correction.value) continue;

    if (correction.field === 'phone_raw' || correction.field === 'phone_e164') {
      // See applyPhoneCorrection: erase-only for `phone_e164`, and a
      // `phone_raw` correction withdraws dialability alongside it.
      const writes = applyPhoneCorrection(correction.field, correction.value);
      if (!writes) {
        // Refused, and SAID so. Silence here would report a policy denial as
        // a no-op.
        rejected.push({
          field: correction.field,
          reason: CORRECTION_REJECTED_PHONE_SUBSTITUTION,
        });
        continue;
      }
      Object.assign(updates, writes);
      applied.push({
        field: correction.field,
        oldValue,
        newValue: writes[correction.field] ?? null,
      });
      continue;
    }

    updates[correction.field] = correction.value;
    applied.push({
      field: correction.field,
      oldValue,
      newValue: correction.value,
    });
  }

  if (applied.length === 0) {
    await updateDSARStatus(dsarId, 'fulfilled', actorId, undefined, client);
    await recordGovernanceAudit({
      action: 'data_corrected',
      actorId,
      entityType: 'candidate',
      entityId: candidateId,
      details: {
        dsar_id: dsarId,
        corrections_applied: 0,
        note: 'All corrections were no-op or rejected',
        // Field names and reason codes only — never a value.
        rejected: rejected.map((r) => `${r.field}:${r.reason}`),
      },
      outcome: 'success',
      correlationId: corrId,
    }, clientOverride);
    return { success: true, corrections: applied, rejected };
  }

  // Apply updates
  const { error } = await client
    .from('candidates')
    .update(updates)
    .eq('id', candidateId);

  if (error) {
    return { success: false, corrections: [] };
  }

  // Mark DSAR as fulfilled
  await updateDSARStatus(dsarId, 'fulfilled', actorId, undefined, client);

  // Audit
  await recordGovernanceAudit({
    action: 'data_corrected',
    actorId,
    entityType: 'candidate',
    entityId: candidateId,
    details: {
      dsar_id: dsarId,
      corrections_applied: applied.length,
      fields: applied.map(a => a.field),
      rejected: rejected.map((r) => `${r.field}:${r.reason}`),
    },
    outcome: 'success',
    correlationId: corrId,
  }, clientOverride);

  return { success: true, corrections: applied, rejected };
}

// ── Row mappers ──────────────────────────────────────────────────────

function mapRowToDSAR(row: Record<string, unknown>): DSARRequest {
  return {
    id: row.id as string,
    candidateId: row.candidate_id as string,
    requestType: row.request_type as DSARRequestType,
    requestStatus: row.request_status as DSARStatus,
    requestedBy: row.requested_by as string,
    requestedAt: row.requested_at as string,
    reviewedBy: row.reviewed_by as string | null,
    reviewedAt: row.reviewed_at as string | null,
    fulfilledAt: row.fulfilled_at as string | null,
    rejectionReason: row.rejection_reason as string | null,
    legalHoldBlocked: row.legal_hold_blocked as boolean,
    notes: row.notes as string | null,
    metadata: row.metadata as Record<string, unknown> | null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}
