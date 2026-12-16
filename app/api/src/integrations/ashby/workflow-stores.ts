/**
 * ashby/workflow-stores.ts — service-role Supabase adapters for the 0031
 * workflow-execution RPCs + the Mission Control read projections. Every call
 * uses the service-role client (RLS-bypassing, server-only); browser roles
 * never reach these tables. Opaque ids + sanitized codes only cross this
 * boundary — no PII, tokens, presigned URLs, transcripts, or recordings.
 *
 * Split from the orchestrators (which stay pure) so unit tests drive in-memory
 * fakes and production wires these thin RPC adapters — the same seam pattern as
 * PR B's ports.ts / stores.ts.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  RuntimeWorkflowStores,
  ExistingLinkRow,
  EnqueueResult,
  OperationClaimRow,
  WorkflowLinkRow,
  AshbyCandidateProfileResult,
  AshbyIntakeType,
  AshbyScreeningIntakeType,
  AshbyProfileOutcome,
  RecommendationTagLink,
  RecommendationTagSource,
} from './orchestration.js';
import { isAshbyIntakeType } from './orchestration.js';
import type { AshbyLinkLookup } from './completion-observer.js';
import { projectIntakeType, projectProfileOutcome } from './candidate-workflow.js';
import { ashbyReviewPath, buildScorecard, type ScorecardSource } from './scorecard.js';
import {
  isV2AdapterBlocked,
  scorecardSourceFromV2Assessment,
  type PersistedV2AssessmentRow,
} from './scorecard-v2-adapter.js';
import { parseEvidenceGrade } from '../../lib/scorecards/evidence.js';
import { readAssessmentEvidence, type StoredAssessmentEvidence } from './assessment-evidence.js';
import { hasThinCallLine, thinCallLine, thinScorecardsEnabled, THIN_MARK_MISSING } from './thin-scorecard.js';
import { toCandidateColumns } from '../../lib/candidate-phone.js';
import { chunkIds, mapChunks, POSTGREST_MAX_ROWS, readAllPages } from '../../lib/id-batches.js';
import { recommendationTagsEnabled, tagClearOnNewApplicationEnabled } from './recommendation-tags.js';
// M045 S3: wake the operation pass after an operation row is written.
import { wake } from '../../lib/wake-bus.js';

/**
 * The assessment columns BOTH scorecard build sites read. One list, so the
 * enqueue-time and execute-time sources are built from identical inputs and
 * their idempotency markers agree. v1 (legacy dimension columns) and v2
 * (per-metric scorecard) columns are both present; `schema_version` decides
 * which builder runs.
 */
const SCORECARD_ASSESSMENT_COLUMNS =
  'id, schema_version, scoring_status, score_scale_max, weighted_score_5, metric_results, '
  + 'english, tone, communication, motivation, role_fit, overall_score, recommendation, summary, provenance, created_at';

/**
 * Build the provider-neutral source for ONE persisted assessment row.
 *
 * v2 (`schema_version = 2`) → the per-metric adapter (dimensions keyed by
 * metric key, carrying the metric name for auto-binding; rich summary from the
 * rationales; red flags from the integrity pass). A blocked v2 row returns
 * `null`, exactly as a missing assessment does — no overall is ever invented
 * for an evidence-incomplete scorecard.
 * v1 (anything else) → the legacy column reader. Its verdict and overall
 * score are passed through RAW (M029, D6): a missing verdict is no longer read
 * as `hold`, nor a missing score as 0, so `buildScorecard` refuses the row
 * (`invalid_recommendation` / `invalid_overall`) instead of writing a made-up
 * Overall Recommendation.
 *
 * `leadLine` (request 2A) is the thin-call line, from `thinCallLine` over the
 * row's stored evidence columns: v2 puts it first in the rich Summary (its
 * length reserved out of the whole-line budget), v1 prefixes it to the stored
 * summary. Both build sites pass the SAME line for one row, so their markers
 * agree.
 */
function scorecardSourceFromAssessmentRow(
  a: Record<string, unknown>,
  applicationLinkId: string,
  externalApplicationId: string | undefined,
  leadLine: string | null = null,
): ScorecardSource | null {
  if (Number(a.schema_version) === 2) {
    const adapted = scorecardSourceFromV2Assessment(a as PersistedV2AssessmentRow, {
      reviewPath: ashbyReviewPath(applicationLinkId),
      externalApplicationId,
      leadLine,
    });
    return isV2AdapterBlocked(adapted) ? null : adapted;
  }
  const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const num = (value: unknown): number => typeof value === 'number' ? value : Number(value) || 0;
  // The stored overall, or null when there is none. Never 0: a missing score
  // must reach buildScorecard as missing, so it refuses instead of sending "1".
  const storedOverall = (value: unknown): number | null => {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim().length > 0 ? Number(value) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const english = obj(a.english), tone = obj(a.tone), communication = obj(a.communication), motivation = obj(a.motivation), roleFit = obj(a.role_fit), provenance = obj(a.provenance);
  return {
    schemaVersion: 1,
    externalApplicationId,
    overallScore: storedOverall(a.overall_score),
    // The raw stored verdict; buildScorecard is the one place that decides it.
    recommendation: typeof a.recommendation === 'string' ? a.recommendation : null,
    dimensions: [
      { key: 'english', score: (num(english.grammar) + num(english.vocabulary) + num(english.fluency) + num(english.coherence)) / 4 },
      { key: 'tone', score: (num(tone.clarity) + num(tone.confidence) + num(tone.professionalism)) / 3 },
      { key: 'communication', score: num(communication.score) },
      { key: 'motivation', score: num(motivation.score) },
      { key: 'role_fit', score: num(roleFit.score) },
    ],
    // The thin line only ever prefixes a real summary: an empty one stays empty,
    // so buildScorecard still refuses it (`empty_summary`).
    summary: typeof a.summary === 'string'
      ? (leadLine && a.summary.trim().length > 0 ? `${leadLine}\n${a.summary.trim()}` : a.summary)
      : '',
    provenance: {
      model: typeof provenance.requestedModel === 'string' ? provenance.requestedModel : undefined,
      scoredAt: typeof a.created_at === 'string' ? a.created_at : undefined,
      version: typeof provenance.prompt_template_version === 'string' ? provenance.prompt_template_version : undefined,
    },
    reviewPath: ashbyReviewPath(applicationLinkId),
    // ONLY the persisted `role_fit.red_flags` array. Never any other
    // provider/user payload key; normalization + bounds live in
    // `normalizeRedFlags` so both build sites agree byte-for-byte.
    redFlags: Array.isArray(roleFit.red_flags) ? roleFit.red_flags : [],
  };
}

const SYSTEM_ACTOR = '00000000-0000-4000-8000-000000000001';

function statusOf(data: unknown): string {
  return (data as { status?: string } | null)?.status ?? 'error';
}

/**
 * 0130 + 0144: the link's `intake_type` (any of the three CHECK values,
 * `r1_public_booking` included, so the pipeline can fence such a link), or
 * undefined for anything outside the CHECK.
 */
function intakeTypeOf(value: unknown): AshbyIntakeType | undefined {
  return isAshbyIntakeType(value) ? value : undefined;
}

/**
 * The 0130 §6 claim's fixed parameters (M017 §1.6): a link is due 15 minutes
 * after it was created (or its engagement last moved), is retried after
 * 6h·2^(attempts−1), and is claimed at most 4 times.
 */
const PROFILE_DUE_MIN_AGE_SECONDS = 900;
const PROFILE_DUE_RETRY_SECONDS = 21_600;
const PROFILE_DUE_MAX_ATTEMPTS = 4;

/** Production WorkflowStores backed by the 0029/0031 tables + RPCs. */
export function createWorkflowStores(client: SupabaseClient, actorId: string = SYSTEM_ACTOR): RuntimeWorkflowStores {
  /**
   * Link-scoped scorecard admission read. Any `scorecard_write` row on the link
   * — any state, any historical operation key, any marker — counts, because an
   * Ashby scorecard cannot be retracted. Throws rather than returning null when
   * the read itself fails, so every caller fails closed.
   *
   * Declared once here and shared by `enqueueScorecardWrite` and (through the
   * store seam) the saga's `enqueueScorecard`, so there is exactly one copy of
   * this query.
   */
  async function findScorecardWriteOperation(applicationLinkId: string): Promise<{ id: string } | null> {
    const { data, error } = await client
      .from('ashby_operations')
      .select('id')
      .eq('provider', 'ashby')
      .eq('application_link_id', applicationLinkId)
      .eq('operation_type', 'scorecard_write')
      .limit(1)
      .maybeSingle();
    if (error) throw new Error('ashby_scorecard_admission_error');
    return data ? { id: String((data as { id: unknown }).id) } : null;
  }

  return {
    async findLinkByApplicationId(externalApplicationId): Promise<ExistingLinkRow | null> {
      const { data, error } = await client
        .from('ashby_application_links')
        .select('id, external_application_id, terminal_state, external_resume_file_handle, external_candidate_id, intake_type')
        .eq('provider', 'ashby')
        .eq('external_application_id', externalApplicationId)
        .maybeSingle();
      if (error) throw new Error('ashby_link_read_error');
      if (!data) return null;
      const row = data as {
        id: string;
        external_application_id: string;
        terminal_state: string | null;
        external_resume_file_handle: string | null;
        external_candidate_id?: string | null;
        intake_type?: string | null;
      };
      const intakeType = intakeTypeOf(row.intake_type);
      return {
        id: row.id,
        externalApplicationId: row.external_application_id,
        terminalState: (row.terminal_state as ExistingLinkRow['terminalState']) ?? null,
        externalResumeFileHandle: row.external_resume_file_handle ?? null,
        externalCandidateId: row.external_candidate_id ?? null,
        ...(intakeType ? { intakeType } : {}),
      };
    },
    /**
     * Backfill-on-reuse. Guarded in SQL as well as by the caller: the `is`
     * filter means a concurrent writer that already set a handle wins and this
     * update matches no row, so a stored handle is never overwritten.
     *
     * 0130 (ADR-0018): the intake filter means a link already stamped
     * `phone_parsing` matches no row either. A resume that arrives after the
     * Ashby profile was applied is never bound, so nothing re-parses over it.
     */
    async bindLinkResumeHandle(applicationLinkId, handle): Promise<void> {
      const { error } = await client
        .from('ashby_application_links')
        .update({ external_resume_file_handle: handle })
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .eq('intake_type', 'resume_parsing')
        .is('external_resume_file_handle', null);
      if (error) throw new Error('ashby_link_handle_backfill_error');
    },
    async bindLinkSubmittedAt(applicationLinkId, submittedAt): Promise<void> {
      const { error } = await client
        .from('ashby_application_links')
        .update({ submitted_at: submittedAt })
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .is('submitted_at', null);
      if (error) throw new Error('ashby_link_submission_backfill_error');
    },
    /**
     * 0114 (C8-F). Backfill-on-reuse of the opaque Ashby candidate id, guarded
     * in SQL: the `is` filter is a compare-and-set, so a concurrent writer that
     * already stored a value wins and this update matches no row. The value is
     * never logged and never placed in an error message.
     */
    async bindLinkExternalCandidateId(applicationLinkId, externalCandidateId): Promise<void> {
      const { error } = await client
        .from('ashby_application_links')
        .update({ external_candidate_id: externalCandidateId })
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .is('external_candidate_id', null);
      if (error) throw new Error('ashby_link_candidate_id_backfill_error');
    },
    async createLink(input): Promise<{ id: string }> {
      const { data, error } = await client
        .from('ashby_application_links')
        .insert({
          provider: 'ashby',
          external_application_id: input.externalApplicationId,
          external_job_id: input.externalJobId,
          external_stage_id: input.externalStageId,
          job_mapping_id: input.jobMappingId,
          external_resume_file_handle: input.externalResumeFileHandle,
          submitted_at: input.submittedAt,
          // 0114 (C8-F): opaque Ashby candidate id; null when absent.
          external_candidate_id: input.externalCandidateId ?? null,
          lifecycle: 'imported',
          // 0208, insert only and only when set: a Hello Christy import sends
          // neither key, so it also inserts on a database before 0208.
          ...(input.callLane === 'cold' ? { call_lane: 'cold' } : {}),
          ...(input.routingBlock === 'stage_conflict'
            ? { routing_block: 'stage_conflict', routing_blocked_at: new Date().toISOString() }
            : {}),
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_link_create_error');
      return { id: (data as { id: string }).id };
    },
    async advanceIngestion(applicationLinkId, nextState, provenance) {
      const { data, error } = await client.rpc('advance_ashby_ingestion', {
        p_application_link_id: applicationLinkId,
        p_next_state: nextState,
        p_content_sha256: provenance?.contentSha256 ?? null,
        p_extractor_version: provenance?.extractorVersion ?? null,
        p_structurer_version: provenance?.structurerVersion ?? null,
        p_failed_reason: provenance?.failedReason ?? null,
      });
      if (error) throw new Error('ashby_ingestion_advance_error');
      return { status: statusOf(data), state: (data as { state?: string } | null)?.state };
    },
    findScorecardWriteOperation,
    async enqueueOperation(input): Promise<EnqueueResult> {
      const { data, error } = await client.rpc('enqueue_ashby_operation', {
        p_application_link_id: input.applicationLinkId,
        p_operation_type: input.operationType,
        p_operation_key: input.operationKey,
        p_depends_on: input.dependsOn ?? null,
        p_marker: input.marker ?? null,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_operation_enqueue_error');
      wake('ashby:operation');
      return { status: statusOf(data), id: (data as { id?: string } | null)?.id };
    },
    async completeOperation(id, leaseToken, externalAnchor, marker): Promise<'ok' | 'not_owned'> {
      const { data, error } = await client.rpc('complete_ashby_operation', {
        p_operation_id: id,
        p_lease_token: leaseToken,
        p_external_anchor: externalAnchor ?? null,
        p_marker: marker ?? null,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_operation_complete_error');
      return statusOf(data) === 'ok' ? 'ok' : 'not_owned';
    },
    async failOperation(id, leaseToken, errorCode, retryable) {
      const { data, error } = await client.rpc('fail_ashby_operation', {
        p_operation_id: id,
        p_lease_token: leaseToken,
        p_error_code: errorCode,
        p_retryable: retryable,
      });
      if (error) throw new Error('ashby_operation_fail_error');
      if (statusOf(data) !== 'ok') return 'not_owned';
      const outcome = (data as { outcome?: string } | null)?.outcome;
      return { outcome: outcome === 'failed' ? 'failed' : 'retry' };
    },
    async deferOperation(id, leaseToken, reasonCode, delaySeconds): Promise<'ok' | 'not_owned'> {
      const { data, error } = await client.rpc('defer_ashby_operation', {
        p_operation_id: id,
        p_lease_token: leaseToken,
        p_reason_code: reasonCode,
        p_delay_seconds: delaySeconds,
      });
      if (error) throw new Error('ashby_operation_defer_error');
      return statusOf(data) === 'ok' ? 'ok' : 'not_owned';
    },
    async deferIngestionParse(applicationLinkId, reasonCode): Promise<{ status: string; attempts?: number }> {
      // The ONLY door through which `extracting -> queued` is reachable. The
      // RPC re-checks the state and the reason allowlist server-side and
      // charges the same 5-attempt requeue budget every other requeue does —
      // this seam does not get to decide any of that.
      const { data, error } = await client.rpc('defer_ashby_ingestion_parse', {
        p_application_link_id: applicationLinkId,
        p_reason: reasonCode,
      });
      if (error) throw new Error('ashby_ingestion_parse_defer_error');
      const row = data as { attempts?: unknown } | null;
      return {
        status: statusOf(data),
        attempts: typeof row?.attempts === 'number' ? row.attempts : undefined,
      };
    },
    async resumeIngestionMidflight(
      applicationLinkId,
      reasonCode,
    ): Promise<{ status: string; attempts?: number; fromState?: string }> {
      // The sanctioned door for `scanning`/`extracting -> queued` when the
      // owning process died. The RPC re-checks the state server-side, REFUSES A
      // ROW TOUCHED RECENTLY (`recently_active` — the lease is not the process,
      // so a live run may still own it), refuses terminal applications, charges
      // the same 5-attempt requeue budget every other requeue does, and writes
      // an audit row. This seam does not get to decide any of that.
      //
      // `structuring` is deliberately NOT recoverable: it is post-persist, so a
      // re-drive hits the 0084 CAS trap. It is counted on the health surface
      // instead.
      const { data, error } = await client.rpc('resume_ashby_ingestion_midflight', {
        p_application_link_id: applicationLinkId,
        p_reason: reasonCode,
      });
      if (error) throw new Error('ashby_ingestion_midflight_resume_error');
      const row = data as { attempts?: unknown; from_state?: unknown } | null;
      return {
        status: statusOf(data),
        attempts: typeof row?.attempts === 'number' ? row.attempts : undefined,
        fromState: typeof row?.from_state === 'string' ? row.from_state : undefined,
      };
    },
    async claimOperation(operationType, owner, leaseSeconds): Promise<OperationClaimRow | null> {
      const { data, error } = await client.rpc('claim_ashby_operation', {
        p_operation_type: operationType,
        p_owner: owner,
        p_lease_seconds: leaseSeconds,
      });
      if (error) throw new Error('ashby_operation_claim_error');
      const row = data as Record<string, unknown> | null;
      if (statusOf(data) !== 'claimed') return null;
      const id = row?.id;
      const leaseToken = row?.lease_token;
      const linkId = row?.application_link_id;
      if (typeof id !== 'string' || typeof leaseToken !== 'string' || typeof linkId !== 'string') {
        throw new Error('ashby_operation_claim_malformed');
      }
      return {
        id,
        operationType: row?.operation_type as OperationClaimRow['operationType'],
        operationKey: typeof row?.operation_key === 'string' ? row.operation_key : null,
        applicationLinkId: linkId,
        leaseToken,
        attempts: typeof row?.attempts === 'number' ? row.attempts : 0,
        maxAttempts: typeof row?.max_attempts === 'number' ? row.max_attempts : 5,
        marker: typeof row?.marker === 'string' ? row.marker : null,
        sourceSessionId: typeof row?.source_session_id === 'string' ? row.source_session_id : null,
        createdAt: typeof row?.created_at === 'string' ? row.created_at : null,
        ageAnchor: typeof row?.age_anchor === 'string' ? row.age_anchor : null,
      };
    },
    async readIngestion(
      applicationLinkId,
    ): Promise<{ state: string; attempts: number; failedReason: string | null } | null> {
      const { data, error } = await client
        .from('ashby_resume_ingestions')
        .select('state, attempts, failed_reason')
        .eq('provider', 'ashby')
        .eq('application_link_id', applicationLinkId)
        .maybeSingle();
      if (error) throw new Error('ashby_ingestion_read_error');
      if (!data) return null;
      const row = data as { state: string; attempts: number; failed_reason?: unknown };
      return {
        state: String(row.state),
        attempts: Number(row.attempts) || 0,
        // A sanitized code (0029 shape), never document text.
        failedReason: typeof row.failed_reason === 'string' ? row.failed_reason : null,
      };
    },
    async readScorecardSource(applicationLinkId, sourceSessionId = null): Promise<ScorecardSource | null> {
      const { data: link, error: linkError } = await client
        .from('ashby_application_links')
        .select('external_application_id, session_id')
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .maybeSingle();
      const sessionId = sourceSessionId ?? (typeof link?.session_id === 'string' ? link.session_id : null);
      if (linkError || !link || !sessionId) return null;
      const { data: assessment, error: assessmentError } = await client
        .from('assessments')
        .select(SCORECARD_ASSESSMENT_COLUMNS)
        .eq('session_id', sessionId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (assessmentError || !assessment) return null;
      // C3 (0114 §4): the grade rides on the source, read TOLERANTLY and
      // separately (never via SCORECARD_ASSESSMENT_COLUMNS, so a stale schema
      // cannot break execute). A real read failure returns null — the
      // worker's retryable `assessment_missing`. Request 2A (M1): the evidence
      // is read BEFORE the source is built, because a thin row's first
      // Summary line is built from it — exactly as at enqueue.
      let evidence: StoredAssessmentEvidence;
      try {
        evidence = await readAssessmentEvidence(
          client,
          String((assessment as unknown as { id: unknown }).id),
        );
      } catch {
        return null;
      }
      const source = scorecardSourceFromAssessmentRow(
        assessment as unknown as Record<string, unknown>,
        applicationLinkId,
        String(link.external_application_id),
        thinCallLine(evidence),
      );
      if (!source) return null;
      return { ...source, evidenceGrade: evidence.grade };
    },
    /**
     * The tag lane's link read: the two Ashby ids, nothing else. Any read
     * failure answers null, which the lane treats as a wait, not a failure.
     */
    async readRecommendationTagLink(applicationLinkId): Promise<RecommendationTagLink | null> {
      const { data, error } = await client
        .from('ashby_application_links')
        .select('external_application_id, external_candidate_id')
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .maybeSingle();
      if (error || !data) return null;
      const r = data as unknown as Record<string, unknown>;
      const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
      return {
        externalCandidateId: nonEmpty(r.external_candidate_id),
        externalApplicationId: nonEmpty(r.external_application_id),
      };
    },
    /**
     * The candidate's authoritative verdict, decided by the 0134 RPC across every
     * link of the candidate. The verdict is the RAW column and nothing else:
     * a missing verdict must never tag a candidate Borderline for a result that
     * has no verdict at all (the scorecard path refuses one too since M029,
     * rather than reading it as `hold`). Any read failure, or an answer that is neither
     * `ok` nor `no_assessment`, is null: the lane waits and reads again.
     */
    async readRecommendationTagSource(
      applicationLinkId,
      externalCandidateId,
    ): Promise<RecommendationTagSource | null> {
      const { data, error } = await client.rpc('ashby_candidate_tag_verdict', {
        p_application_link_id: applicationLinkId,
        p_external_candidate_id: externalCandidateId,
      });
      if (error || !data || typeof data !== 'object') return null;
      const r = data as Record<string, unknown>;
      if (r.status === 'no_assessment') {
        return { status: 'no_assessment', recommendation: null, evidenceGrade: null };
      }
      if (r.status === 'not_interested') {
        return { status: 'not_interested', recommendation: null, evidenceGrade: null };
      }
      // 0212: the person waits on a newer application with no result of its
      // own. Switch on: no tag. Switch off: today's answer, which the SQL
      // carries along (`superseded_status` and the ok fields), so the lane
      // does exactly what it did before 0212. Anything else is unreadable.
      if (r.status === 'superseded_by_new_application') {
        if (tagClearOnNewApplicationEnabled()) {
          return { status: 'superseded_by_new_application', recommendation: null, evidenceGrade: null };
        }
        if (r.superseded_status === 'not_interested') {
          return { status: 'not_interested', recommendation: null, evidenceGrade: null };
        }
        if (r.superseded_status !== 'ok') return null;
        return {
          status: 'ok',
          recommendation: r.recommendation ?? null,
          evidenceGrade: parseEvidenceGrade(r.evidence_grade),
        };
      }
      if (r.status !== 'ok') return null;
      return {
        status: 'ok',
        recommendation: r.recommendation ?? null,
        evidenceGrade: parseEvidenceGrade(r.evidence_grade),
      };
    },
    async readLink(applicationLinkId): Promise<WorkflowLinkRow | null> {
      const { data, error } = await client
        .from('ashby_application_links')
        .select(
          'id, external_application_id, external_job_id, job_mapping_id, ' +
            'candidate_id, session_id, invite_id, lifecycle, terminal_state, ' +
            'external_resume_file_handle, intake_type',
        )
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId)
        .maybeSingle();
      if (error) throw new Error('ashby_link_read_error');
      if (!data) return null;
      const r = data as unknown as Record<string, unknown>;
      const intakeType = intakeTypeOf(r.intake_type);
      return {
        id: String(r.id),
        externalApplicationId: String(r.external_application_id),
        externalJobId: (r.external_job_id as string | null) ?? null,
        externalResumeFileHandle: (r.external_resume_file_handle as string | null) ?? null,
        jobMappingId: (r.job_mapping_id as string | null) ?? null,
        candidateId: (r.candidate_id as string | null) ?? null,
        sessionId: (r.session_id as string | null) ?? null,
        inviteId: (r.invite_id as string | null) ?? null,
        lifecycle: String(r.lifecycle),
        terminalState: (r.terminal_state as WorkflowLinkRow['terminalState']) ?? null,
        ...(intakeType ? { intakeType } : {}),
      };
    },
    async parkOperationAwaitingDelivery(id, leaseToken, externalAnchor): Promise<'ok' | 'not_owned'> {
      const { data, error } = await client.rpc('park_ashby_operation_awaiting_delivery', {
        p_operation_id: id,
        p_lease_token: leaseToken,
        p_external_anchor: externalAnchor,
      });
      if (error) throw new Error('ashby_operation_park_error');
      return statusOf(data) === 'ok' ? 'ok' : 'not_owned';
    },
    async markWritebackPending(applicationLinkId, reason): Promise<{ status: string }> {
      const { data, error } = await client.rpc('mark_ashby_writeback_pending', {
        p_application_link_id: applicationLinkId,
        p_reason: reason,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_writeback_pending_error');
      return { status: statusOf(data) };
    },
    async ensurePhoneEngagement(applicationLinkId): Promise<{
      status: string;
      engagementId?: string;
    }> {
      const { data, error } = await client.rpc('ensure_ashby_phone_engagement', {
        p_application_link_id: applicationLinkId,
        p_now: new Date().toISOString(),
      });
      if (error) throw new Error('ashby_phone_engagement_error');
      // `0057` returns `engagement_id` on every branch that has one. The
      // caller needs it to defer the dial while question generation runs; it
      // is an opaque identifier and never logged.
      const row = (data ?? {}) as Record<string, unknown>;
      const engagementId = typeof row.engagement_id === 'string' ? row.engagement_id : undefined;
      return { status: statusOf(data), ...(engagementId ? { engagementId } : {}) };
    },

    async deferPhoneDialForQuestions(engagementId, graceSeconds): Promise<{ status: string }> {
      const { data, error } = await client.rpc('defer_phone_dial_for_questions', {
        p_engagement_id: engagementId,
        p_grace_seconds: graceSeconds,
        p_now: new Date().toISOString(),
      });
      if (error) throw new Error('phone_dial_defer_error');
      return { status: statusOf(data) };
    },
    async applyAshbyCandidateProfile(input): Promise<AshbyCandidateProfileResult> {
      // 0130 §5. Every decision — terminal link, mapping, DSAR hold,
      // engagement state, intake stamp, the once-only, never-shared number —
      // is the RPC's. This seam only narrows what it is handed: the strict
      // gate is re-applied at the write (`toCandidateColumns`), no number
      // travels with a skip reason, and name and email travel only for
      // phone_parsing, the one intake that may fill them.
      const phoneParsing = input.intake === 'phone_parsing';
      const { data, error } = await client.rpc('apply_ashby_candidate_profile', {
        p_application_link_id: input.applicationLinkId,
        p_intake: input.intake,
        p_name: phoneParsing ? input.name ?? null : null,
        p_email: phoneParsing ? input.email ?? null : null,
        p_phone_raw: input.phoneRaw,
        p_phone_e164: input.skipReason === null
          ? toCandidateColumns({ raw: input.phoneRaw, e164: input.phoneE164, valid: true }).phone_e164
          : null,
        p_skip_reason: input.skipReason,
        p_now: new Date().toISOString(),
      });
      // Never `error.message`: a database error can echo the arguments.
      if (error) throw new Error('ashby_candidate_profile_error');
      // Codes, flags and an opaque engagement id only; the RPC returns no
      // contact value and no answer key names one.
      const row = (data ?? {}) as Record<string, unknown>;
      const engagementId = typeof row.engagement_id === 'string' ? row.engagement_id : undefined;
      return {
        status: statusOf(data),
        ...(engagementId ? { engagementId } : {}),
        // Through the closed vocabulary, as every other reader of the column:
        // the profile job logs this value, so it must only ever be a code.
        profileOutcome: projectProfileOutcome(row.profile_outcome),
        numberApplied: row.number_applied === true,
        identityApplied: row.identity_applied === true,
        intakeStamped: row.intake_stamped === true,
      };
    },
    async recordAshbyProfileOutcome(applicationLinkId, outcome): Promise<void> {
      // A plain write of the two columns; the closed vocabulary is a CHECK.
      const { error } = await client
        .from('ashby_application_links')
        .update({ profile_outcome: outcome, profile_checked_at: new Date().toISOString() })
        .eq('provider', 'ashby')
        .eq('id', applicationLinkId);
      if (error) throw new Error('ashby_profile_outcome_write_error');
    },
    async claimAshbyProfileDue({ limit }): Promise<string[]> {
      // 0130 §6. Due-ness, SKIP LOCKED, the attempt count and the backoff are
      // all decided in SQL, so Ashby polling stays bounded across machines
      // and restarts whatever happens to the job.
      const { data, error } = await client.rpc('claim_ashby_profile_due', {
        p_limit: limit,
        p_min_age_seconds: PROFILE_DUE_MIN_AGE_SECONDS,
        p_retry_seconds: PROFILE_DUE_RETRY_SECONDS,
        p_max_attempts: PROFILE_DUE_MAX_ATTEMPTS,
        p_now: new Date().toISOString(),
      });
      if (error) throw new Error('ashby_profile_due_claim_error');
      const rows = (Array.isArray(data) ? data : []) as Array<{ application_link_id?: unknown }>;
      return rows
        .map((r) => r?.application_link_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    },
    async enqueueScorecardWrite(applicationLinkId, sessionId, opts = {}): Promise<{ status: string }> {
      // Request 2A, the thin-call backfill (POST .../scorecards/thin-backfill):
      // `dryRun` runs every check and stops right before the enqueue RPC
      // (`would_enqueue`); `allowPausedMapping` also admits a PAUSED mapping
      // that is not archived and is a screening mapping. The live path passes
      // neither, so it is exactly what it was.
      const dryRun = opts.dryRun === true;
      const allowPausedMapping = opts.allowPausedMapping === true;
      // Cycle writeback is opt-in until the tenant contract is verified to
      // accept multiple feedback submissions on one application. The default
      // remains the legacy, one-scorecard-per-link behavior for cycle 1.
      let cycleNumber = 1;
      let cycleExisting: { id: string } | null = null;
      if (process.env.ASHBY_RESCREEN_SCORECARD_ENABLED === 'true') {
        const { data: phoneEngagement, error: phoneError } = await client
          .from('phone_engagements')
          .select('application_link_id,cycle_number')
          .eq('session_id', sessionId)
          .maybeSingle();
        if (phoneError) throw new Error('ashby_scorecard_enqueue_error');
        if (
          phoneEngagement &&
          phoneEngagement.application_link_id === applicationLinkId &&
          typeof phoneEngagement.cycle_number === 'number'
        ) {
          cycleNumber = phoneEngagement.cycle_number;
          if (cycleNumber > 1) {
            const { data: existingCycle, error: existingCycleError } = await client
              .from('ashby_operations')
              .select('id')
              .eq('provider', 'ashby')
              .eq('application_link_id', applicationLinkId)
              .eq('operation_type', 'scorecard_write')
              .eq('source_session_id', sessionId)
              .limit(1)
              .maybeSingle();
            if (existingCycleError) throw new Error('ashby_scorecard_enqueue_error');
            cycleExisting = existingCycle ? { id: String((existingCycle as { id: unknown }).id) } : null;
            if (cycleExisting) return { status: 'duplicate' };
          }
        }
      }

      // LINK-SCOPED idempotency for the initial cycle, ahead of everything
      // else. An Ashby scorecard
      // cannot be retracted, so at most ONE scorecard_write operation may ever
      // exist per application link — regardless of which historical marker
      // version (or review-path shape) produced the first one. This covers
      // legacy rows written before the marker stopped hashing the review path;
      // the stable, link-derived operation_key below covers the concurrent
      // case via the existing uq_ashby_operations_key constraint.
      // Fail closed: a lookup we could not complete must never be read as
      // "no scorecard yet" and produce a second provider write. The read lives
      // in `findScorecardWriteOperation` so the saga's `enqueueScorecard` uses
      // the SAME guard through the store seam instead of a second copy of it.
      let existing: { id: string } | null = null;
      if (cycleNumber === 1) {
        try {
          existing = await findScorecardWriteOperation(applicationLinkId);
        } catch {
          throw new Error('ashby_scorecard_enqueue_error');
        }
        if (existing) return { status: 'duplicate' };
      }

      const { data: link, error: linkError } = await client
        .from('ashby_application_links')
        .select('external_application_id, external_job_id, job_mapping_id, ashby_job_mappings ( status, feedback_form_id, archived_at, mapping_kind )')
        .eq('id', applicationLinkId)
        .maybeSingle();
      if (linkError || !link) return { status: 'link_missing' };
      const rawMapping = (link as Record<string, unknown>).ashby_job_mappings;
      const mapping = (Array.isArray(rawMapping) ? rawMapping[0] : rawMapping) as Record<string, unknown> | null;
      // Only the approved, enabled mapping can publish. Paused/drifted mappings
      // remain parked and never create an outbound operation. The one
      // exception is the admin's explicit thin-call backfill (request 2A, M5):
      // with `allowPausedMapping` a PAUSED mapping is admitted too, but only
      // when it is not archived (an archived mapping is always paused, 0109)
      // and is a screening mapping. Drift and any other status stay refused,
      // and the verified form is still required either way.
      const statusAdmitted = mapping?.status === 'enabled'
        || (allowPausedMapping
          && mapping?.status === 'paused'
          && mapping.archived_at == null
          && mapping.mapping_kind === 'screening');
      if (!statusAdmitted || mapping?.feedback_form_id !== '1c9a92c0-c18f-4bf1-898f-c29e71d7d303') {
        return { status: 'mapping_inactive' };
      }
      const { data: assessment, error: assessmentError } = await client
        .from('assessments')
        .select(SCORECARD_ASSESSMENT_COLUMNS)
        .eq('session_id', sessionId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (assessmentError || !assessment) return { status: 'assessment_missing' };
      // C3 (0114 §4): the interview-coverage grade, read tolerantly and
      // separately: a missing column is null (= decision, the pre-0114
      // behaviour); any other read error fails closed like every other read in
      // this seam. An INSUFFICIENT row ("a thin call") is refused here, BEFORE
      // the enqueue RPC, only while ASHBY_THIN_SCORECARDS_ENABLED is off. With
      // it on (request 2A) the row is enqueued, and its Summary opens with the
      // thin line built from the same four columns the execute-time read uses.
      let evidence: StoredAssessmentEvidence;
      try {
        evidence = await readAssessmentEvidence(
          client,
          String((assessment as unknown as { id: unknown }).id),
        );
      } catch {
        throw new Error('ashby_scorecard_enqueue_error');
      }
      const thin = evidence.grade === 'insufficient';
      if (thin && !thinScorecardsEnabled()) return { status: 'evidence_insufficient' };
      // The SAME builder the execute-time read uses, so the marker hashed here
      // is the marker the worker recomputes. A v2 row that is not fully
      // evidenced yields no source and is not enqueued (a human confirms it
      // first) — reported distinctly from a missing assessment.
      const source = scorecardSourceFromAssessmentRow(
        assessment as unknown as Record<string, unknown>,
        applicationLinkId,
        typeof (link as Record<string, unknown>).external_application_id === 'string'
          ? String((link as Record<string, unknown>).external_application_id)
          : undefined,
        thinCallLine(evidence),
      );
      if (!source) return { status: 'assessment_incomplete' };
      const built = buildScorecard(source, { min: 1, max: 4 });
      if (!built.ok) return { status: `scorecard_${built.reason}` };
      // M1: a thin card never leaves without its line. Unreachable while the
      // builder above passes it; a guard, because the card cannot be retracted.
      if (thin && !hasThinCallLine(built.scorecard.summary)) return { status: THIN_MARK_MISSING };
      // The backfill's dry run: every check above passed; nothing is written.
      // It also makes the RPC's one remaining refusal (0073): the session must
      // be a phone engagement of this link, or the real run answers
      // `session_mismatch`. A dry run never says `would_enqueue` for a row the
      // real run refuses.
      if (dryRun) {
        const { data: engagement, error: engagementError } = await client
          .from('phone_engagements')
          .select('id')
          .eq('application_link_id', applicationLinkId)
          .eq('session_id', sessionId)
          .limit(1)
          .maybeSingle();
        if (engagementError) throw new Error('ashby_scorecard_enqueue_error');
        return { status: engagement ? 'would_enqueue' : 'session_mismatch' };
      }
      // Every cycle, including the initial one, must bind the exact assessment
      // session before the operation can be claimed. The link-derived initial
      // key preserves the existing one-scorecard-per-link idempotency guard.
      const result = await client.rpc('enqueue_ashby_cycle_scorecard', {
        p_application_link_id: applicationLinkId,
        p_session_id: sessionId,
        p_operation_key: cycleNumber > 1
          ? `ashby:scorecard:cycle:${applicationLinkId}:${sessionId}`
          : `ashby:scorecard:link:${applicationLinkId}`,
        p_marker: built.marker,
        p_actor_id: actorId,
        p_now: new Date().toISOString(),
      });
      if (result.error) throw new Error('ashby_scorecard_enqueue_error');
      wake('ashby:operation');
      return { status: statusOf(result.data) };
    },
    async enqueueRecommendationTag(applicationLinkId, sessionId): Promise<{ status: string }> {
      // Kill switch: off means no operation is created. Ones already pending
      // wait, and the lane picks them up when the switch comes back on.
      if (!recommendationTagsEnabled()) return { status: 'disabled' };
      // Every decision (terminal link, mapping, session ownership, newest
      // assessment, the per-revision key) is the RPC's.
      const { data, error } = await client.rpc('enqueue_ashby_recommendation_tag', {
        p_application_link_id: applicationLinkId,
        p_session_id: sessionId,
        p_actor_id: actorId,
        p_now: new Date().toISOString(),
      });
      if (error) throw new Error('ashby_recommendation_tag_enqueue_error');
      wake('ashby:operation');
      return { status: statusOf(data) };
    },
    async enqueueNewApplicationTag(applicationLinkId, opts = {}): Promise<{ status: string }> {
      // 0212. Both switches off mean no call: pending operations wait, and
      // with the clear switch off nothing new is enqueued (today's behaviour).
      if (!recommendationTagsEnabled()) return { status: 'disabled' };
      if (!tagClearOnNewApplicationEnabled()) return { status: 'switch_off' };
      const dryRun = opts.dryRun === true;
      // Every decision (terminal link, screening mapping, paused / drift
      // mapping, the person's verdict now, the per-link key) is the RPC's.
      const { data, error } = await client.rpc('enqueue_ashby_new_application_tag', {
        p_application_link_id: applicationLinkId,
        p_actor_id: actorId,
        p_include_paused: opts.allowPausedMapping === true,
        p_dry_run: dryRun,
        p_now: new Date().toISOString(),
      });
      if (error) throw new Error('ashby_new_application_tag_enqueue_error');
      const status = statusOf(data);
      if (!dryRun && status === 'inserted') wake('ashby:operation');
      return { status };
    },
  };
}

/**
 * Session -> Ashby application link lookup for the completion observer.
 * Returns null for the overwhelmingly common case of a non-Ashby session, so
 * the observer costs one indexed lookup on the ordinary recruiter path.
 */
export function createAshbyLinkLookup(client: SupabaseClient): AshbyLinkLookup {
  return {
    async findLinkBySessionId(sessionId) {
      // Browser/legacy sessions may still be linked directly on the
      // application row. Phone cycles are linked through their own immutable
      // engagement row because one application may now have several sessions.
      const { data: direct, error: directError } = await client
        .from('ashby_application_links')
        .select('id, terminal_state')
        .eq('provider', 'ashby')
        .eq('session_id', sessionId)
        .maybeSingle();
      if (directError) throw new Error('ashby_link_by_session_error');
      if (direct) {
        const row = direct as { id: string; terminal_state: string | null };
        return { id: String(row.id), terminalState: row.terminal_state ?? null };
      }

      const { data: phone, error: phoneError } = await client
        .from('phone_engagements')
        .select('application_link_id')
        .eq('session_id', sessionId)
        .limit(1)
        .maybeSingle();
      if (phoneError) throw new Error('ashby_link_by_session_error');
      if (!phone || typeof phone.application_link_id !== 'string') return null;
      const { data: link, error: linkError } = await client
        .from('ashby_application_links')
        .select('id, terminal_state')
        .eq('provider', 'ashby')
        .eq('id', phone.application_link_id)
        .maybeSingle();
      if (linkError) throw new Error('ashby_link_by_session_error');
      if (!link) return null;
      const row = link as { id: string; terminal_state: string | null };
      return { id: String(row.id), terminalState: row.terminal_state ?? null };
    },
  };
}

// ── Mission Control read + action store ──────────────────────────────────────

/** A sanitized mapping row for Mission Control (no PII/tokens). */
export interface MissionControlMapping {
  id: string;
  externalJobId: string;
  status: 'paused' | 'enabled' | 'drift';
  statusReason: string | null;
  deliveryMode: string;
  hasAiStage: boolean;
  hasTaStage: boolean;
  label: string | null;
  /**
   * The mapping's role (an internal uuid, never tenant data), or null. Lets
   * Mission Control show which role a job screens for, including a role that
   * has since been deactivated.
   */
  roleId: string | null;
  /**
   * 0152: `screening` (the AI screening flow) or `r1_interview` (an AI Interview mapping: no role,
   * no stages, it only lets candidates of the job book the R1 interview). Optional only so older
   * fakes still compile; the store always sets it.
   */
  kind?: 'screening' | 'r1_interview';
  updatedAt: string;
}

/** A sanitized workflow row for Mission Control (no PII/tokens). */
export interface MissionControlWorkflow {
  applicationLinkId: string;
  externalApplicationId: string;
  externalJobId: string | null;
  lifecycle: string;
  terminalState: string | null;
  ingestionState: string | null;
  operations: Array<{ id: string; type: string; state: string; errorCode: string | null }>;
  /**
   * Status of the screening session this application was materialized into,
   * or null when no session exists yet (or it could not be read).
   *
   * This is what makes a failed completion-park LEGIBLE. `observeAshbyCompletion`
   * is deliberately best-effort with respect to scoring — it must never discard
   * a scored assessment — so a transient RPC failure can leave a screened
   * application without its `writeback_pending` lifecycle. That combination
   * (`sessionStatus === 'completed'` while `lifecycle !== 'writeback_pending'`
   * and no terminal state) is exactly the stranded case, and it is visible here
   * rather than only in a log line. Re-parking is idempotent, so an operator
   * who sees it can act on it. A session status enum is not PII.
   */
  sessionStatus: string | null;
  /** Opaque internal session id for authorized recruiter review navigation. */
  sessionId?: string | null;
  /**
   * C3 (0114 §4): true when this workflow is parked `writeback_pending`, has no
   * scorecard write, and its NEWEST assessment (across the link's own session
   * and its phone cycles' sessions) is graded `insufficient`: a thin call with
   * no scorecard in Ashby. Since request 2A (ASHBY_THIN_SCORECARDS_ENABLED on)
   * a thin call WITH a verdict gets a card marked as thin, so this is a thin
   * call with no verdict (no card can carry an Overall value), or one whose
   * write was refused. A re-screen is the usual next step. The Christy tag
   * still follows the raw verdict's lean (M028). Derived by a JOIN on the assessment's
   * grade, never from the park's audit reason (which `already_pending` does
   * not persist). `false` when not held; `null` when it could not be read —
   * a diagnostic, never a reason to fail the list.
   */
  heldForEvidence?: boolean | null;
  /**
   * M017 (0130): the link's intake type, and the last Ashby profile check's
   * outcome code (null before any check). Both are codes from closed CHECKs;
   * anything else reads as null. Optional only so older fakes still compile;
   * the store always sets both. 0144: an `r1_public_booking` link (the M035
   * public booking import) reads as null too: Christy does not screen it.
   */
  intakeType?: AshbyScreeningIntakeType | null;
  profileOutcome?: AshbyProfileOutcome | null;
  updatedAt: string;
}

/** Admin-supplied mapping provisioning input. Opaque tenant ids only. */
export interface MissionControlMappingUpsert {
  /** Existing mapping id for an update; omit to create. */
  id?: string | null;
  externalJobId: string;
  roleId: string;
  ownerId: string;
  deliveryMode: 'email' | 'manual' | 'both';
  aiScreeningStageId?: string | null;
  taScreeningStageId?: string | null;
  feedbackFormId?: string | null;
  interviewId?: string | null;
  attributionUserId?: string | null;
  /** Non-sensitive display label only — never PII or a secret. */
  label?: string | null;
  actorId: string;
}

/** Outcome of an atomic manual-invite hand-off. Never carries the token. */
export interface MissionControlInviteIssue {
  status: string;
  inviteId?: string;
  revokedInvites?: number;
}

/**
 * Outcome of archiving ("deleting") a mapping (0109). `ok` covers a repeat
 * archive too (`alreadyArchived: true`); `mapping_enabled` means pause first.
 * Open-ended because the RPC owns the vocabulary (e.g. `actor_required`).
 */
export interface MissionControlArchiveResult {
  status: 'ok' | 'mapping_enabled' | 'not_found' | (string & {});
  alreadyArchived?: boolean;
}

export interface MissionControlStore {
  /**
   * Read the role discriminator before an Ashby mapping is created.  This is
   * deliberately part of the injected store: Mission Control routes must not
   * bypass their test/runtime store with a global Supabase client.
   */
  roleInterviewKind(roleId: string): Promise<{ interviewKind: string | null } | null>;
  /** Live (non-archived) mappings only — an archived mapping is "deleted". */
  listMappings(limit: number): Promise<MissionControlMapping[]>;
  /**
   * The Ashby job id of EVERY live mapping, paged past the row cap. What a cut
   * `listMappings` page cannot answer: is this job already mapped? Throws when
   * it cannot read them all.
   */
  listMappedJobIds(): Promise<string[]>;
  listWorkflows(limit: number): Promise<MissionControlWorkflow[]>;
  /**
   * Create/update a mapping. Always lands `paused`; never enables.
   *
   * 0109: a create for a job whose only mapping is archived inserts a NEW
   * row (the archived one stays frozen with its history). `conflict` means a
   * create collided with a job that already has a LIVE mapping (a Postgres
   * unique violation, mapped here rather than thrown); `archived` means an
   * update was addressed to an archived row. Both are caller-actionable, not
   * server faults. Any other RPC refusal code passes through unchanged.
   */
  upsertMapping(input: MissionControlMappingUpsert): Promise<{ status: string; id?: string }>;
  /**
   * 0152: create an AI Interview mapping (kind r1_interview), ENABLED at once, with no role and no
   * stages (create_ashby_interview_mapping). `already_mapped` when the job has a live mapping of
   * either kind (also a lost race on the unique index). Optional so older fakes still compile.
   */
  createInterviewMapping?(input: { externalJobId: string; label: string | null; ownerId: string; actorId: string }):
    Promise<{ status: string; id?: string }>;
  /**
   * "Delete" a mapping from Mission Control by ARCHIVING it (0109). The row and
   * every candidate link to it are kept; it only stops being listed and can
   * never be enabled again. Refusing an enabled mapping, the idempotent repeat
   * and the audit row are all decided inside the RPC.
   */
  archiveMapping(mappingId: string, actorId: string): Promise<MissionControlArchiveResult>;
  /**
   * Atomically revoke every prior active invite for the application's session
   * and issue exactly one new one, storing ONLY the supplied digest. The
   * caller mints the plaintext and is the only holder of it.
   */
  reissueManualInvite(input: {
    applicationLinkId: string;
    tokenDigest: string;
    expiresAt: string;
    actorId: string;
  }): Promise<MissionControlInviteIssue>;
  setMappingStatus(mappingId: string, status: 'paused' | 'enabled', reason: string | null, actorId: string): Promise<{ status: string; mappingStatus?: string }>;
  cancelApplication(linkId: string, terminalState: string, reason: string | null, actorId: string): Promise<{ status: string; cancelledOperations?: number; cancelledIngestion?: number }>;
  retryOperation(operationId: string, actorId: string): Promise<{ status: string }>;
  /**
   * Audited admin retry of ONE parse-class `failed_review` resume ingestion.
   *
   * Bounded by construction and NOT a counter reset: the RPC charges an
   * attempt against the unchanged 0032 ceiling, so an exhausted row is refused
   * rather than resurrected. It refuses a terminal application, a row that is
   * not `failed_review`, and every reason outside the parse-availability
   * allowlist — a document verdict stays a document verdict.
   *
   * Legacy generic `parse_error` IS accepted, for one reason: rows written
   * before failures were sub-classified cannot say which of nine causes they
   * were, and one bounded retry is what turns an unfalsifiable row into a
   * named one. It is still counted, so it cannot be repeated indefinitely.
   */
  retryIngestionParse(applicationLinkId: string, actorId: string): Promise<{ status: string }>;
  /**
   * ONE-SHOT release of a LEGACY `parse_bad_output` ingestion (0041).
   *
   * Separate from `retryIngestionParse` on purpose. That door asks "is this
   * a machine-class failure?" and must go on refusing every document
   * verdict. This one asks a different question — "was this row written
   * while our own stdout channel could still be polluted?" — and the answer
   * is decided entirely server-side against a boundary the migration
   * stamped, never against anything a caller supplies.
   */
  retryLegacyBadOutput(applicationLinkId: string, actorId: string): Promise<{ status: string }>;
  /**
   * Audited re-drive of a MODEL-DEGRADED ready ingestion (0084).
   *
   * Separate from both doors above on purpose: they demand `failed_review`,
   * and the row this one exists for is the one every other door refuses for
   * ever — a "successful" ingestion whose structuring silently fell back to
   * the deterministic extractor (RCA 2026-09-07: one of three identical
   * résumés), leaving the candidate permanently non-dialable. Eligibility —
   * state `ready`, a `deterministic-fallback%` structurer tag, a non-terminal
   * link, the unchanged five-attempt ceiling — is decided entirely
   * server-side in the RPC. Nothing here can widen it.
   */
  retryModelDegraded(applicationLinkId: string, actorId: string): Promise<{ status: string }>;
}

/**
 * Read the ingestion `state` out of a PostgREST embedded resource.
 *
 * PostgREST decides the SHAPE of an embed from the relationship's cardinality:
 * a to-MANY embed arrives as an ARRAY, a to-ONE embed as a plain OBJECT.
 * `ashby_resume_ingestions` carries `unique (application_link_id)` (0029), so
 * it is to-one and arrives as an object — but this projection indexed it as
 * `[0]`, which on an object is always `undefined`. The result was
 * `ingestionState: null` on EVERY workflow, including rows demonstrably rested
 * in `failed_review`: an operator working the Mission Control list could never
 * see a parse failure there. The failure stayed visible only through the health
 * surface (`invite_blocked_failed_ingestion`), which is why it went unnoticed.
 *
 * The sibling `ashby_operations` embed has no such unique constraint, so it is
 * genuinely to-many and its existing array handling is correct and untouched.
 *
 * Both shapes are accepted here. Not because the cardinality is in doubt, but
 * because a projection that silently returns `null` when its input shape shifts
 * is exactly what produced this defect; an absent, null, empty or malformed
 * embed degrades to `null` explicitly rather than by accident.
 */
export function readEmbeddedIngestionState(embed: unknown): string | null {
  if (embed === null || embed === undefined) return null;
  const row = Array.isArray(embed) ? embed[0] : embed;
  if (row === null || typeof row !== 'object') return null;
  const state = (row as { state?: unknown }).state;
  return typeof state === 'string' && state.length > 0 ? state : null;
}

/**
 * C3 (0114 §4): which listed workflows are HELD FOR EVIDENCE — thin calls with
 * no scorecard (see `heldForEvidence`) — a JOIN from the link to its sessions
 * (its own `session_id` plus every phone cycle's) to the newest assessment's
 * `evidence_grade`.
 *
 * Only links that could be held are examined: parked `writeback_pending`,
 * non-terminal, and with no `scorecard_write` operation. Two bounded `in (...)`
 * reads, strictly additive like the session-status read: a failed read (or a
 * schema without the column) marks every candidate `null` and never takes the
 * list down. Returns link id -> held, for the examined links only.
 */
async function readHeldForEvidence(
  client: SupabaseClient,
  rows: ReadonlyArray<Record<string, unknown>>,
): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  const candidates = rows.filter((r) => {
    const ops = (r.ashby_operations as Array<{ operation_type?: unknown }> | null) ?? [];
    return r.lifecycle === 'writeback_pending'
      && r.terminal_state == null
      && !ops.some((o) => o.operation_type === 'scorecard_write');
  });
  if (candidates.length === 0) return out;
  const linkIds = candidates.map((r) => String(r.id));
  try {
    const sessionsByLink = new Map<string, Set<string>>();
    for (const r of candidates) {
      const set = new Set<string>();
      if (typeof r.session_id === 'string' && r.session_id.length > 0) set.add(r.session_id);
      sessionsByLink.set(String(r.id), set);
    }
    // Both reads go in id batches (a page holds up to 200 links, and each
    // link can add sessions), and any failed batch, or one that may have been
    // truncated at the row cap, makes every link unreadable (`null`) rather
    // than quietly "not held".
    const engagements = await readInIdBatches<{ application_link_id?: unknown; session_id?: unknown }>(
      linkIds,
      (chunk) => client
        .from('phone_engagements')
        .select('application_link_id, session_id')
        .in('application_link_id', chunk),
    );
    for (const e of engagements) {
      if (typeof e.application_link_id !== 'string' || typeof e.session_id !== 'string') continue;
      sessionsByLink.get(e.application_link_id)?.add(e.session_id);
    }
    const sessionIds = [...new Set([...sessionsByLink.values()].flatMap((s) => [...s]))];
    if (sessionIds.length === 0) {
      for (const id of linkIds) out.set(id, false);
      return out;
    }
    // A session's rows all land in one batch, still newest first.
    const assessments = await readInIdBatches<{ session_id?: unknown; evidence_grade?: unknown; created_at?: unknown }>(
      sessionIds,
      (chunk) => client
        .from('assessments')
        .select('session_id, evidence_grade, created_at')
        .in('session_id', chunk)
        .order('created_at', { ascending: false }),
    );
    // Newest first, so the first row seen per session is that session's latest.
    const latestBySession = new Map<string, { grade: string | null; createdAt: string }>();
    for (const a of assessments) {
      if (typeof a.session_id !== 'string' || latestBySession.has(a.session_id)) continue;
      latestBySession.set(a.session_id, {
        grade: parseEvidenceGrade(a.evidence_grade),
        createdAt: typeof a.created_at === 'string' ? a.created_at : '',
      });
    }
    for (const [linkId, sessions] of sessionsByLink) {
      let newest: { grade: string | null; createdAt: string } | null = null;
      for (const s of sessions) {
        const latest = latestBySession.get(s);
        if (latest && (newest === null || latest.createdAt > newest.createdAt)) newest = latest;
      }
      out.set(linkId, newest?.grade === 'insufficient');
    }
  } catch {
    for (const id of linkIds) out.set(id, null);
  }
  return out;
}

/**
 * The rows of one `.in()` read over `ids`, in batches of ID_BATCH_SIZE
 * (lib/id-batches.ts says why), in batch order. Throws when a batch errors, or
 * answers a full POSTGREST_MAX_ROWS page, which may have been cut short without
 * an error; the first failure stops new batches.
 */
async function readInIdBatches<T>(
  ids: readonly string[],
  read: (chunk: string[]) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<T[]> {
  const batches = await mapChunks(chunkIds(ids), async (chunk) => {
    const { data, error } = await read(chunk);
    if (error) throw new Error('held_for_evidence_read_error');
    const rows = (Array.isArray(data) ? data : []) as T[];
    if (rows.length >= POSTGREST_MAX_ROWS) throw new Error('held_for_evidence_read_truncated');
    return rows;
  });
  return (batches as T[][]).flat();
}

/** A link that was not examined is not held (`false`); an unreadable one is `null`. */
function heldOf(map: Map<string, boolean | null>, linkId: string): boolean | null {
  const held = map.get(linkId);
  return held === undefined ? false : held;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Hard ceiling on pages of live mappings' job ids: 20 pages of POSTGREST_MAX_ROWS
 * is 20,000 mappings. Past it the read fails rather than leaving jobs out.
 */
const MAPPED_JOB_IDS_MAX_PAGES = 20;

/** SQLSTATE unique_violation, as PostgREST reports it on `error.code`. */
const PG_UNIQUE_VIOLATION = '23505';

/** Mission Control read/action store (service-role; sanitized projections). */
export function createMissionControlStore(client: SupabaseClient): MissionControlStore {
  return {
    async roleInterviewKind(roleId) {
      const { data, error } = await client
        .from('roles')
        .select('interview_kind')
        .eq('id', roleId)
        .maybeSingle();
      if (error) throw new Error('ashby_mc_role_read_error');
      if (!data) return null;
      return {
        interviewKind: typeof data.interview_kind === 'string' ? data.interview_kind : null,
      };
    },
    async listMappings(limit): Promise<MissionControlMapping[]> {
      const { data, error } = await client
        .from('ashby_job_mappings')
        .select('id, external_job_id, status, status_reason, delivery_mode, ai_screening_stage_id, ta_screening_stage_id, label, role_id, mapping_kind, updated_at')
        .eq('provider', 'ashby')
        // An archived mapping is what Mission Control calls "deleted" (0109).
        // The row is kept on purpose — candidate links, funnel attribution
        // and backlog-import history still point at it — so hiding it from
        // this list is the whole of the delete as far as a user can see. It
        // is filtered HERE, in the query, so the limit counts only live rows
        // and no caller can forget to drop it.
        .is('archived_at', null)
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error('ashby_mc_mappings_error');
      return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        externalJobId: String(r.external_job_id),
        status: r.status as MissionControlMapping['status'],
        statusReason: (r.status_reason as string | null) ?? null,
        deliveryMode: String(r.delivery_mode),
        hasAiStage: r.ai_screening_stage_id != null,
        hasTaStage: r.ta_screening_stage_id != null,
        label: (r.label as string | null) ?? null,
        // A uuid or nothing: anything else a row could hold is reported as
        // null rather than passed to a client that will look it up.
        roleId: typeof r.role_id === 'string' && UUID_RE.test(r.role_id) ? r.role_id : null,
        kind: r.mapping_kind === 'r1_interview' ? 'r1_interview' : 'screening',
        updatedAt: String(r.updated_at),
      }));
    },
    async listMappedJobIds(): Promise<string[]> {
      const read = await readAllPages<{ external_job_id?: unknown }>((from, to) => client
        .from('ashby_job_mappings')
        .select('external_job_id')
        .eq('provider', 'ashby')
        .is('archived_at', null)
        .order('id', { ascending: true })
        .range(from, to), MAPPED_JOB_IDS_MAX_PAGES);
      if (!read.ok) throw new Error('ashby_mc_mapped_job_ids_error');
      return [...new Set(read.rows
        .map((r) => r.external_job_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0))];
    },
    async listWorkflows(limit): Promise<MissionControlWorkflow[]> {
      const { data, error } = await client
        .from('ashby_application_links')
        .select(
          'id, external_application_id, external_job_id, lifecycle, terminal_state, session_id, updated_at, ' +
            'intake_type, profile_outcome, ' +
            'ashby_resume_ingestions ( state ), ' +
            'ashby_operations ( id, operation_type, state, error_code )',
        )
        .eq('provider', 'ashby')
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error('ashby_mc_workflows_error');

      const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;

      // Session status is fetched as a SEPARATE bounded query rather than an
      // embedded join: it is a strictly additive diagnostic, so a failure to
      // read it must degrade to `null` and never take down the workflow list
      // that operators rely on.
      const sessionIds = [...new Set(
        rows.map((r) => r.session_id).filter((v): v is string => typeof v === 'string' && v.length > 0),
      )];
      // In batches of ID_BATCH_SIZE: a 200-row page names up to 200 sessions
      // (lib/id-batches.ts says why one `.in()` over them all is unsafe). A
      // failed batch leaves only its own sessions null.
      const sessionStatus = new Map<string, string>();
      await mapChunks(chunkIds(sessionIds), async (chunk) => {
        try {
          const { data: sessions, error: sessErr } = await client
            .from('call_sessions')
            .select('id, status')
            .in('id', chunk);
          if (sessErr) return;
          for (const s of ((sessions ?? []) as Array<{ id?: unknown; status?: unknown }>)) {
            if (typeof s.id === 'string' && typeof s.status === 'string') {
              sessionStatus.set(s.id, s.status);
            }
          }
        } catch {
          // Diagnostic only — leave this batch's sessionStatus null.
        }
      });

      const heldForEvidence = await readHeldForEvidence(client, rows);

      return rows.map((r) => {
        const ops = (r.ashby_operations as Array<{ id: string; operation_type: string; state: string; error_code: string | null }> | null) ?? [];
        return {
          applicationLinkId: String(r.id),
          externalApplicationId: String(r.external_application_id),
          externalJobId: (r.external_job_id as string | null) ?? null,
          lifecycle: String(r.lifecycle),
          terminalState: (r.terminal_state as string | null) ?? null,
          ingestionState: readEmbeddedIngestionState(r.ashby_resume_ingestions),
          operations: ops.map((o) => ({ id: o.id, type: o.operation_type, state: o.state, errorCode: o.error_code ?? null })),
          sessionStatus: typeof r.session_id === 'string' ? sessionStatus.get(r.session_id) ?? null : null,
          // The id is an opaque internal reference, not candidate data. It is
          // returned only to the already-authenticated Mission Control surface
          // so an authorized reviewer can open the existing session view.
          sessionId: typeof r.session_id === 'string' ? r.session_id : null,
          // `null` (unreadable) must survive — `??` would turn it into false.
          heldForEvidence: heldOf(heldForEvidence, String(r.id)),
          intakeType: projectIntakeType(r.intake_type),
          profileOutcome: projectProfileOutcome(r.profile_outcome),
          updatedAt: String(r.updated_at),
        };
      });
    },
    async setMappingStatus(mappingId, status, reason, actorId) {
      const { data, error } = await client.rpc('set_ashby_mapping_status', {
        p_mapping_id: mappingId,
        p_status: status,
        p_reason: reason,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_set_status_error');
      return { status: statusOf(data), mappingStatus: (data as { mapping_status?: string } | null)?.mapping_status };
    },
    async cancelApplication(linkId, terminalState, reason, actorId) {
      const { data, error } = await client.rpc('cancel_ashby_application', {
        p_application_link_id: linkId,
        p_terminal_state: terminalState,
        p_reason: reason,
        p_actor_id: actorId,
        p_actor_type: 'recruiter',
      });
      if (error) throw new Error('ashby_mc_cancel_error');
      const d = data as { status?: string; cancelled_operations?: number; cancelled_ingestion?: number } | null;
      return { status: d?.status ?? 'error', cancelledOperations: d?.cancelled_operations, cancelledIngestion: d?.cancelled_ingestion };
    },
    async retryOperation(operationId, actorId) {
      // 0032: an AUDITED, attempt-bounded, terminal-safe RPC. The prior direct
      // table UPDATE discarded the actor (an unattributable admin action) and
      // ignored max_attempts, and — because the 0029 terminal trigger guards
      // INSERT only — could return a failed operation to `pending` on a
      // withdrawn application, which a runtime would then execute.
      const { data, error } = await client.rpc('retry_ashby_operation', {
        p_operation_id: operationId,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_retry_error');
      return { status: statusOf(data) };
    },
    async retryIngestionParse(applicationLinkId, actorId) {
      const { data, error } = await client.rpc('recover_ashby_ingestion_parse', {
        p_application_link_id: applicationLinkId,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_ingestion_retry_error');
      return { status: statusOf(data) };
    },
    async retryLegacyBadOutput(applicationLinkId, actorId) {
      // 0041. Every eligibility decision — reason, boundary, one-shot flag,
      // ceiling, terminal link — is made inside the RPC. Nothing here can
      // widen it.
      const { data, error } = await client.rpc('recover_ashby_legacy_bad_output', {
        p_application_link_id: applicationLinkId,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_legacy_bad_output_error');
      return { status: statusOf(data) };
    },
    async retryModelDegraded(applicationLinkId, actorId) {
      // 0084. Every eligibility decision — ready state, the
      // deterministic-fallback structurer tag, terminal link, ceiling,
      // in-flight job — is made inside the RPC. Nothing here can widen it.
      const { data, error } = await client.rpc('recover_ashby_model_degraded', {
        p_application_link_id: applicationLinkId,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_model_degraded_error');
      return { status: statusOf(data) };
    },
    async reissueManualInvite(input): Promise<MissionControlInviteIssue> {
      const { data, error } = await client.rpc('reissue_ashby_manual_invite', {
        p_application_link_id: input.applicationLinkId,
        // DIGEST ONLY — the plaintext token never crosses this boundary.
        p_token_digest: input.tokenDigest,
        p_expires_at: input.expiresAt,
        p_actor_id: input.actorId,
      });
      if (error) throw new Error('ashby_mc_reissue_error');
      const row = data as { status?: string; invite_id?: string; revoked_invites?: number } | null;
      return {
        status: statusOf(data),
        inviteId: row?.invite_id,
        revokedInvites: typeof row?.revoked_invites === 'number' ? row.revoked_invites : undefined,
      };
    },
    async upsertMapping(input) {
      // Mapping creation ALWAYS lands paused. Enabling stays a separate,
      // explicit admin action gated by the DB completeness + drift checks.
      const { data, error } = await client.rpc('upsert_ashby_job_mapping', {
        p_mapping_id: input.id ?? null,
        p_external_job_id: input.externalJobId,
        p_role_id: input.roleId,
        p_ai_screening_stage_id: input.aiScreeningStageId ?? null,
        p_ta_screening_stage_id: input.taScreeningStageId ?? null,
        p_feedback_form_id: input.feedbackFormId ?? null,
        p_interview_id: input.interviewId ?? null,
        p_attribution_user_id: input.attributionUserId ?? null,
        p_owner_id: input.ownerId,
        p_delivery_mode: input.deliveryMode,
        p_invite_ttl_hours: 24,
        // ALWAYS paused on create/update through this surface. Enabling is a
        // separate, explicit admin action (POST /mappings/:id/resume) that the
        // DB still gates on stage completeness and absence of drift.
        p_status: 'paused',
        p_label: input.label ?? null,
        p_actor_id: input.actorId,
      });
      if (error) {
        // 0109: one LIVE mapping per job is enforced by a partial unique index,
        // so a create for a job that already has a live mapping — two admins
        // racing the dialog, or a picker older than someone else's save —
        // raises unique_violation. That is a conflict the caller can resolve
        // by refreshing, not a server fault; say so instead of throwing.
        // Nothing from the database error itself is carried out.
        if ((error as { code?: unknown }).code === PG_UNIQUE_VIOLATION) return { status: 'conflict' };
        throw new Error('ashby_mc_upsert_mapping_error');
      }
      // `archived` (an update addressed to a deleted mapping) and every other
      // refusal arrive as a status and pass straight through.
      return { status: statusOf(data), id: (data as { id?: string } | null)?.id };
    },
    async createInterviewMapping(input) {
      const { data, error } = await client.rpc('create_ashby_interview_mapping', {
        p_external_job_id: input.externalJobId,
        p_label: input.label,
        p_owner_id: input.ownerId,
        p_actor_id: input.actorId,
      });
      if (error) {
        if ((error as { code?: unknown }).code === PG_UNIQUE_VIOLATION) return { status: 'already_mapped' };
        throw new Error('ashby_mc_interview_mapping_error');
      }
      return { status: statusOf(data), id: (data as { id?: string } | null)?.id };
    },
    async archiveMapping(mappingId, actorId) {
      // 0109. "Delete" is an ARCHIVE, never a row delete: a hard delete would
      // null the mapping out of every candidate link it imported (ON DELETE
      // SET NULL) or be refused outright by the backlog-import FK. Refusing an
      // enabled mapping, the idempotent repeat and the audit row are all
      // decided inside the RPC. Nothing here can widen it.
      const { data, error } = await client.rpc('archive_ashby_job_mapping', {
        p_mapping_id: mappingId,
        p_actor_id: actorId,
      });
      if (error) throw new Error('ashby_mc_archive_mapping_error');
      const already = (data as { already_archived?: unknown } | null)?.already_archived;
      return {
        status: statusOf(data),
        ...(typeof already === 'boolean' ? { alreadyArchived: already } : {}),
      };
    },
  };
}
