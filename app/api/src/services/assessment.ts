import { supabase } from '../lib/supabase.js';
import { runClaudeJSONWithProvenance } from '../lib/claude.js';
import { env } from '../lib/env.js';
import { observeAshbyCompletion } from '../integrations/ashby/completion-observer.js';
import { createAshbyLinkLookup, createWorkflowStores } from '../integrations/ashby/workflow-stores.js';
import { buildAssessmentPrompt, formatResumeFacts, NO_RESUME_ON_FILE_FACTS } from '../lib/prompts.js';
import { insertNotificationIntent } from '../lib/notification-intent.js';
import type { Assessment, TranscriptTurn } from '../lib/types.js';
import { scoringProvenance } from '../lib/model-provenance.js';
import { loadActiveRoleScorecard } from '../lib/scorecards/store.js';
import { scoreWithScorecard } from '../lib/scorecards/scorer.js';
import { ScorecardValidationError } from '../lib/scorecards/domain.js';
import { analyzeResumeIntegrity } from '../lib/scorecards/integrity.js';
import {
  appendPhoneScoringPolicy,
  buildPhoneScoringContext,
  phoneCarriedAnswerCreditEnabled,
  phoneSttScoringEnabled,
} from '../lib/scorecards/phone-policy.js';
import {
  ANSWERED_DISPOSITIONS,
  EVIDENCE_COLUMN_NAMES,
  carriedAnswerOwners,
  canAutoReject,
  evidenceColumns,
  gradeEvidence,
  isMissingColumnError,
  parseEvidenceGrade,
  parseEvidenceReason,
  type EvidenceGrade,
  type EvidenceMeasurement,
} from '../lib/scorecards/evidence.js';
import {
  createPhoneStores,
  createPhoneReadStore,
  PHONE_SYSTEM_ACTOR,
  PHONE_VOICE_CALLBACK_DURATION_SECONDS,
  type SchedulePhoneAppointmentStatus,
} from '../lib/phone-screening/index.js';
import { createLogger } from '../lib/logger.js';
import { mustRead, tryWrite } from '../lib/db-checked.js';

const assessmentLog = createLogger('assessment');

// ── Scoring eligibility ─────────────────────────────────────────────────

/**
 * VOI-08: stable error code thrown by the technical scoring preflight.
 * The only session state eligible for initial scoring is `completed` with
 * the authoritative `conversation_complete` terminal reason.
 */
export const ERR_SESSION_NOT_COMPLETED = 'ERR_SESSION_NOT_COMPLETED';
/** The R1 isolation read is unavailable; callers must fail closed before any
 * legacy scoring work. */

/**
 * Phase 4: a RESCORE was requested for a session whose role has no active v2
 * scorecard. A rescore produces an immutable `schema_version = 2` revision, so
 * without a scorecard there is nothing to score against — fail closed rather
 * than fabricate a v1 rescore (v1 rows carry no supersede/revision semantics
 * and fall outside `uq_assessments_v2_session_revision`). The admin route maps
 * this stable code to a 409.
 */
export const ERR_RESCORE_NO_SCORECARD = 'ERR_RESCORE_NO_SCORECARD';

/**
 * Phase 4: the bounded rescore-insert retry exhausted against a persistent
 * (session_id, revision) race — nothing was written. The admin route maps this
 * stable code to a RETRYABLE 409 (the caller may retry with the SAME request id,
 * whose idempotency read then adopts whichever revision eventually landed). It
 * must map to 409, never fall through to a 500.
 */
export const ERR_RESCORE_REVISION_CONFLICT = 'rescore_revision_conflict';

/**
 * The transcript could not be read. Scoring stops before any model call: an unread transcript is not an
 * empty one. Nothing was written, so the caller's retry scores the call normally.
 */
export const ERR_TRANSCRIPT_READ = 'transcript_read_failed';
/** The same for the role (its required skills) and the candidate (their resume): an unread one is not an empty one. */
export const ERR_ROLE_READ = 'assessment_role_read_failed';
export const ERR_CANDIDATE_READ = 'assessment_candidate_read_failed';

// ── Runner abstraction for testability ──────────────────────────────────

/**
 * 0044: the phone path needs an EXPLICIT source, and the browser path must not
 * change at all. So the option is optional, its absence means `browser`, and
 * the browser insert payload is byte-identical to what it was before — the
 * column is simply not passed and the database default applies.
 */
export interface RunAssessmentOptions {
  /**
   * Which screening channel is asking. Omit and the source is DERIVED from
   * the session itself — see `runAssessmentImpl`. Passing `'phone'` forces it;
   * passing `'browser'` cannot force a phone session into the browser
   * partition, because the caller does not get to decide what a session is.
   */
  readonly source?: 'browser' | 'phone';
  /**
   * 0072: the phone call ended before the plan completed (candidate hangup,
   * network drop, worker crash), so this scores a PARTIAL transcript. It sets
   * `assessments.partial = true` and records the coverage / disconnect detail
   * in `raw`. Scoring itself is unchanged — it reads `transcript_turns`, which
   * carry exactly the turns that were captured before the disconnect, and never
   * depends on the recording. Absent/false means a complete screening.
   */
  readonly partial?: boolean;
  /** 0072: questions covered when the call dropped (cursor). */
  readonly covered?: number | null;
  /** 0072: plan length; null when unresolvable (still scored). */
  readonly total?: number | null;
  /**
   * 0072: the partial-finalize disconnect token, one of
   * `PHONE_DISCONNECT_REASONS` (`candidate_hangup` | `worker_crash` |
   * `unobserved_disconnect` (0125) | `disconnected`). Stored verbatim in
   * `raw.partial.disconnect_reason`; only `worker_crash` grades as an
   * infrastructure fault (evidence.ts). No PII.
   */
  readonly disconnectReason?: string;
  /**
   * Phase 4: EXPLICIT IMMUTABLE RESCORE. When present, this re-scores an
   * already-completed session against its role's CURRENT active v2 scorecard
   * and persists a NEW immutable revision that supersedes the latest one — the
   * prior row is never mutated or deleted. It is idempotent per `requestId`:
   * the `uq_assessments_rescore_request` partial index admits at most one
   * assessment per id, so a repeat returns the existing revision without
   * re-scoring. A rescore requires an active v2 scorecard; a role without one
   * throws `ERR_RESCORE_NO_SCORECARD`. Absent → the ordinary first-score path,
   * entirely unchanged (revision defaults to 1, no supersede, no request id).
   */
  readonly rescore?: { readonly requestId: string };
}

export interface AssessmentRunner {
  (sessionId: string, options?: RunAssessmentOptions): Promise<Assessment & { id: string }>;
}

/**
 * Default runner: connects to real Supabase and the configured HTTP LLM provider.
 * Override in tests via injectAssessmentRunner() to avoid network/CLI calls.
 */
let _runAssessment: AssessmentRunner = runAssessmentImpl;
export function injectAssessmentRunner(fn: AssessmentRunner | null): void {
  _runAssessment = fn ?? runAssessmentImpl;
}

/**
 * Score a completed screening session and persist the assessment.
 *
 * BROWSER: unchanged from before 0044 — inserts a new assessment row each
 * call, guarded only by the non-concurrent `terminal_reason` preflight.
 * PHONE (`{ source: 'phone' }`): idempotent for real. The partial unique index
 * `uq_assessments_phone_session` admits exactly one row per session, and a
 * caller that loses the race REUSES the winner's row without repeating the
 * notification intent, the candidate status update or the Ashby writeback.
 * Delegates to the injected runner (default: real implementation).
 * The default provenance-aware inference call uses the configured provider's
 * single circuit breaker; no nested breaker is added here. Provider failures
 * affect that breaker, while invalid JSON is a BusinessError and does not.
 */
export async function runAssessment(
  sessionId: string,
  options?: RunAssessmentOptions,
): Promise<Assessment & { id: string }> {
  return _runAssessment(sessionId, options);
}

// ── Real implementation ─────────────────────────────────────────────────

async function runAssessmentImpl(
  sessionId: string,
  options?: RunAssessmentOptions,
): Promise<Assessment & { id: string }> {
  const { data: session, error: sErr } = await supabase
    .from('call_sessions')
    .select('id,candidate_id,owner_id,role_id,status,terminal_reason,external_call_id,started_at,interview_round_id')
    .eq('id', sessionId)
    .single();
  // Preserve the legacy failure exactly.  It still fails closed: without a
  // resolved session no legacy scorer work can run.
  if (sErr || !session) throw new Error(`session not found: ${sErr?.message}`);
  if (session.interview_round_id) throw new Error('r1_session');

  // ── THE SOURCE IS DERIVED, NOT TRUSTED ──────────────────────────────
  // Four callers reach this function — the phone completion endpoint, the
  // worker scoring callback, the admin re-score route and the screening
  // queue — and only one of them knows it is holding a phone session. If the
  // source came from the caller, an admin re-scoring a phone session would
  // write `source = 'browser'`: false provenance, outside
  // `uq_assessments_phone_session` (so insertable repeatedly, re-firing the
  // notification intent, the candidate status rewrite and the Ashby
  // writeback each time), and invisible to `apply_phone_event`'s existence
  // check — which would then refuse the completion of a screening that IS
  // scored.
  //
  // `external_call_id` is the deterministic phone room name the dialer
  // provisions and `start_phone_assessment` verifies, so the session itself
  // is the authority on what channel it belongs to. An explicit `'phone'`
  // still forces the phone partition; an explicit `'browser'` cannot force a
  // phone session out of it.
  const isPhone =
    options?.source === 'phone' || isPhoneSession(session.external_call_id as unknown);

  // Phase 4: EXPLICIT IMMUTABLE RESCORE. A caller-supplied request id turns this
  // call into a re-score of an already-completed session against the role's
  // CURRENT active v2 scorecard, producing a NEW revision. Absent → the ordinary
  // first-score path below, unchanged.
  const rescoreRequestId = options?.rescore?.requestId ?? null;
  const isRescore = rescoreRequestId !== null;

  // VOI-08: technical scoring eligibility — fail closed unless the session is
  // completed with the authoritative initial scoring reason. Blocks
  // failed/cancelled/expired/in_progress/created/waiting, missing/null or
  // malformed reasons, and the assessment_done repeat path.
  const isCleanTerminal =
    session.status === 'completed' &&
    session.terminal_reason === 'conversation_complete';

  // 0072: the WORKER-CRASH partial. When a worker crashes, 0071's 30s reclaim
  // sets the attempt `abandoned` and drives the SESSION `expired`/`grace_timeout`
  // (finalizing the MP3) long before the 0072 sweep's 180s grace elapses — so
  // the sweep sees an ALREADY-terminal `expired`/`grace_timeout` session, leaves
  // it terminal (re-transitioning `expired -> completed` is not a legal edge),
  // and enqueues its scoring with `partial:true`. Without admitting this exact
  // shape here the crash scorecard would DLQ against the `completed` guard and
  // never land — the owner's hard requirement (scorecard AND MP3 on EVERY
  // disconnect mode) would fail on the crash path. Narrow on purpose: ONLY the
  // phone path, ONLY a caller-declared partial, ONLY the `grace_timeout` reason
  // 0071 stamps — an ordinary `expired`/`failed`/`cancelled` session is still
  // rejected. Scoring itself is unchanged: it reads `transcript_turns`, exactly
  // the turns captured before the crash, and never depends on the recording.
  const isCrashPartialTerminal =
    isPhone &&
    options?.partial === true &&
    session.status === 'expired' &&
    session.terminal_reason === 'grace_timeout';

  if (isRescore) {
    // A rescore runs ONLY on a session that reached completion. It deliberately
    // does NOT fall into the phone idempotent-completion reuse below: that path
    // collapses to a single row per session (`maybeSingle`), whereas a rescored
    // session has SEVERAL. `assessment_done` (a prior score already flipped the
    // reason) is the ordinary case here, so gate on `completed` alone.
    if (session.status !== 'completed') {
      throw new Error(ERR_SESSION_NOT_COMPLETED);
    }
    // IDEMPOTENCY FIRST: a repeat with the same request id returns the existing
    // revision unchanged — no re-score, no new row, none of the follow-on work.
    // `uq_assessments_rescore_request` guarantees at most one, so this makes an
    // admin retry safe, and it happens BEFORE any transcript fetch or LLM call.
    const already = await loadAssessmentByRescoreRequestId(rescoreRequestId!);
    if (already) return already;
  } else if (!isCleanTerminal && !isCrashPartialTerminal) {
    // 0044: for the PHONE path only, an already-scored session is a SUCCESS,
    // not a refusal. Two legs racing a completion is the ordinary case a
    // reconnect creates: the winner scores and flips `terminal_reason` to
    // `assessment_done`, and the loser arrives here. Throwing would make the
    // loser report a scoring failure for a screening that is, in fact,
    // scored — and the worker would then decline to claim a completion that
    // is legitimately owed.
    //
    // The reuse is read from the DATABASE, never assumed from the status: if
    // there is no phone assessment row, this still throws.
    if (isPhone) {
      const existing = await loadPhoneAssessment(sessionId);
      if (existing) return existing;
    }
    throw new Error(ERR_SESSION_NOT_COMPLETED);
  }

  // M036 S05: future initial phone assessments only (never a rescore, never
  // browser). When ON, reuse a persisted row even if its assessment_done stamp
  // has not landed yet, so no new-policy inference is spent on a call that is
  // already scored. Best effort, like the legacy reuse: on a failed read the
  // insert-time 23505 reuse below stays the authority, so an existing row is
  // never replaced and a transient read error never costs the call its card.
  const phonePolicyEnabled = phoneSttScoringEnabled({ channel: isPhone ? 'phone' : 'browser', isRescore });
  if (phonePolicyEnabled) {
    const existing = await loadPhoneAssessment(sessionId);
    if (existing) return existing;
  }

  // 0067: the PRE-CONSENT (gate) turns — the greeting and consent exchange —
  // are flagged `is_gate = true` and are NOT part of the scored screening. They
  // exist for the recruiter transcript, not for the model. Excluded here so the
  // score is computed over the assessment proper. The column defaults to false,
  // so legacy rows (and every browser session) are unaffected.
  const { data: turns, error: turnsErr } = await supabase
    .from('transcript_turns')
    .select('speaker,text')
    .eq('session_id', sessionId)
    .eq('is_gate', false)
    .order('turn_index', { ascending: true });
  if (turnsErr) throw new Error(ERR_TRANSCRIPT_READ);

  const transcript: TranscriptTurn[] = (turns ?? []).map((t) => ({
    speaker: t.speaker as 'bot' | 'candidate',
    text: t.text,
  }));

  let roleTitle = 'the role';
  let requiredSkills: string[] = [];
  if (session.role_id) {
    const role = await mustRead(ERR_ROLE_READ, supabase
      .from('roles')
      .select('title,required_skills')
      .eq('id', session.role_id)
      .single());
    if (role) {
      roleTitle = role.title;
      requiredSkills = (role.required_skills as string[]) ?? [];
    }
  }

  const candidate = await mustRead(ERR_CANDIDATE_READ, supabase
    .from('candidates')
    .select('name,parsed,resume_id')
    .eq('id', session.candidate_id)
    .single());

  // Shared candidate context for whichever scoring path runs.
  const candidateName = candidate?.name ?? null;
  // M017: whether a resume is on file is decided by `resume_id`, never inferred
  // from the parse. A phone-parsing intake has no resume at all, and scoring it
  // against an all-"unknown" fact sheet would make every claim look unbacked.
  const resumeOnFile = candidate?.resume_id != null;
  const resumeFacts = resumeOnFile
    ? formatResumeFacts((candidate?.parsed as any) ?? null)
    : NO_RESUME_ON_FILE_FACTS;
  // Anchor for any relative callback phrase the candidate used. The phone
  // path always has a session start; the browser path never asks for a
  // callback, so a missing anchor there is harmless.
  const callTimestampIso =
    typeof (session as { started_at?: unknown }).started_at === 'string'
      ? ((session as { started_at?: string }).started_at as string)
      : undefined;

  // FORWARD-ONLY v2 SELECTION: if the role has an ACTIVE, immutable scorecard
  // configuration (migration 0088), this screening is scored against that
  // role's configured metrics and persisted as `schema_version = 2`. Otherwise
  // the legacy v1 dimension scoring runs, byte-identical to before. A missing
  // scorecard resolves to null (see store.ts), so the v1 path is the default.
  const activeScorecard = session.role_id
    ? await loadActiveRoleScorecard(supabase, session.role_id)
    : null;

  // Phase 4: a rescore is a v2-ONLY operation — there is no immutable-revision
  // model for the legacy v1 dimension path. A role without an active scorecard
  // therefore cannot be rescored; fail closed (the route maps this to a 409)
  // rather than silently writing a v1 row that supersedes nothing. This is
  // checked before scoring, so no LLM call is made on the reject.
  if (isRescore && !activeScorecard) {
    throw new Error(ERR_RESCORE_NO_SCORECARD);
  }

  // The next immutable revision and the row it supersedes. A FIRST score (no
  // rescore) stays revision 1 with no supersede. A RESCORE reads the current
  // max revision for this session across ALL schema versions and advances it;
  // the prior row is never touched. Null max → the session has no assessment yet,
  // so the rescore writes revision 1 with no supersede (a request-id-tagged first
  // score).
  //
  // ALL-SCHEMA max, not v2-only: a phone session first scored as v1 (revision 1,
  // source='phone') and later rescored would, under a v2-only max, recompute
  // revision 1 forever — colliding with uq_assessments_phone_session (partial
  // over source='phone' AND revision=1, schema-agnostic, 0088) on every one of
  // the bounded retries and finally throwing. Advancing off the all-schema max
  // sends that rescore to revision 2, clear of both the phone index and
  // uq_assessments_v2_session_revision.
  let rescoreRevision = 1;
  let supersedesAssessmentId: string | null = null;
  if (isRescore) {
    const latest = await loadLatestRevisionAnySchema(sessionId);
    rescoreRevision = (latest?.maxRevision ?? 0) + 1;
    supersedesAssessmentId = latest?.id ?? null;
  }

  // The object returned to callers and handed to the phone callback backstop.
  // v1 → the scored Assessment; v2 → the ScorecardAssessmentV2 result (no v1
  // sub-scores, no `callback` — so the backstop is a safe no-op for v2). Cast at
  // the branch because the fixed runner signature is v1-shaped; the runtime
  // value is the genuine result and no v1 field is ever fabricated.
  let assessmentForReturn: Assessment;
  // Drives the candidate status write below. v2 may be 'human_review'; the
  // comparison there only cares about 'reject', so the wider union is safe.
  let recommendationValue: 'advance' | 'hold' | 'reject' | 'human_review';
  // True when the v2 verdict is PROVISIONAL (incomplete_evidence — scored over a
  // SUBSET of metrics). A provisional verdict is shown on the card but must NOT
  // auto-terminate the candidate below, even if the provisional call is 'reject'.
  let isProvisionalRecommendation = false;
  let scoringProvenanceValue: ReturnType<typeof scoringProvenance>;
  let basePayload: Record<string, unknown>;

  if (activeScorecard) {
    // Only immutable server progress records establish boundary provenance.
    // Missing/failed reads mean UNKNOWN, never proof of non-delivery. The
    // first/last_turn_index columns are deliberately NOT read: under per-item
    // persistence they name where boundary turns would have been inserted, not
    // the exchange that answered the question, so they cannot link a boundary
    // to transcript turns.
    let deliveryEvidence: unknown;
    if (phonePolicyEnabled) {
      try {
        const { data, error } = await supabase
          .from('phone_session_progress')
          .select('question_key,question_index,disposition')
          .eq('session_id', sessionId)
          .order('question_index', { ascending: true });
        if (!error) deliveryEvidence = data;
      } catch {
        // Existing evidence grading retains its own fail-closed read below.
      }
    }
    const phoneScoring = phonePolicyEnabled ? buildPhoneScoringContext({
      channel: 'phone',
      isRescore,
      roleId: session.role_id ?? null,
      callTimestampIso,
      // phone-evidence-v2: the role's scorecard text (metric instructions and
      // rubrics) IS the verified role requirement. No separate role-facts
      // profile is supplied, and only the call date from the resolved facts is
      // printed. Candidate parses and stored questions are never requirements.
      deliveryEvidence,
    }, { master: 'on', sttAware: 'on', datedFacts: 'on' }) : undefined;
    // ── SCHEMA v2: role-configured scorecard scoring ────────────────────
    let scored: Awaited<ReturnType<typeof scoreWithScorecard>>;
    try {
      scored = await scoreWithScorecard(
        phoneScoring ? { infer: async (prompt: string) => {
          const { data } = await runClaudeJSONWithProvenance<unknown>(
            appendPhoneScoringPolicy(prompt, phoneScoring),
            { model: env.deepseekScoringModel },
          );
          return data;
        } } : {},
        {
          scorecard: activeScorecard,
          roleTitle,
          candidateName,
          transcript,
          resumeFacts,
          callTimestampIso,
        },
      );
    } catch (err) {
      // A hard scorer/provider failure gets a NAMED boundary signal before it
      // propagates. The queue retries this job to its cap and, on exhaustion,
      // DLQs it — where v_funnel_failures now surfaces it (0091). Sanitized: the
      // error message (which can carry provider text) is never logged, only its
      // class.
      //
      // A validation failure carries a stable PII-free code naming the rule the
      // model output broke. It is logged as rejection_reason and becomes the
      // rethrown message, because the queue stores ONLY a code-shaped message
      // (runner.ts sanitizeErrorCode) — the sentence message used to collapse
      // to 'unknown_error' in job_queue/job_dlq/v_funnel_failures. The original
      // error stays reachable as `cause`. Provider errors (DeepseekError /
      // BusinessError) are rethrown unchanged so their own codes still apply.
      const validationCode = err instanceof ScorecardValidationError ? err.code : undefined;
      assessmentLog.warn('unknown_event', {
        error_category: 'scorecard_scoring_failed',
        error_type: err instanceof Error ? err.name : 'unknown',
        rejection_reason: validationCode,
      });
      throw validationCode !== undefined ? new Error(validationCode, { cause: err }) : err;
    }
    // Provenance is the configured scoring model (the v2 scorer's default infer
    // uses exactly this model); required and fail-closed if missing.
    scoringProvenanceValue = scoringProvenance(env.deepseekScoringModel);
    recommendationValue = scored.recommendation;
    isProvisionalRecommendation = scored.status === 'incomplete_evidence';
    assessmentForReturn = scored as unknown as Assessment;
    // Supplementary résumé-integrity + role-fit signals. FAIL-SOFT by contract
    // (analyzeResumeIntegrity never throws — a provider/parse failure returns
    // empty), so it can never block a scorecard that already scored. Persisted
    // into the same v1-shaped resume_conflicts / role_fit columns the candidate
    // card already reads, so a v2 screening surfaces résumé conflicts and the
    // matched-skills / gaps / red-flags summary too.
    //
    // Skipped entirely when the candidate said nothing (no candidate turns):
    // there is nothing to assess, it avoids fabricated flags from thin input,
    // and it saves a wasted provider call. NOTE: this second call shares the one
    // provider circuit breaker with the fail-CLOSED metric scorer, so it roughly
    // doubles per-v2-screening provider pressure; that is an accepted trade-off
    // for a queued, retryable, fail-soft supplementary signal (skipping the
    // no-input case keeps the extra volume off degenerate screenings).
    const integrity = transcript.some((turn) => turn.speaker !== 'bot')
      ? await analyzeResumeIntegrity(
          {},
          { roleTitle, candidateName, transcript, resumeFacts, callTimestampIso, phoneScoring },
        )
      : { roleFit: null, resumeConflicts: [] };
    // M017: with no resume on file there is nothing to conflict with, so any
    // conflict the model reports is invented. Forced empty, which omits the
    // column exactly as an analysis that found none does.
    const resumeConflicts = resumeOnFile ? integrity.resumeConflicts : [];
    basePayload = {
      session_id: sessionId,
      candidate_id: session.candidate_id,
      // v2 metadata satisfying chk_assessments_v2_shape (relaxed by 0091):
      // metric_results is a non-null jsonb array; a 'complete' row always carries a
      // weighted_score_5, and an 'incomplete_evidence' row carries a PROVISIONAL one
      // when >=1 metric was scored (null only when none were — partial scoring).
      schema_version: 2,
      revision: rescoreRevision,
      // Phase 4: on a RESCORE this new revision records the row it supersedes and
      // the idempotency key. On a first score both keys are omitted so the column
      // defaults (null) apply and the payload is byte-identical to before.
      ...(isRescore
        ? {
            supersedes_assessment_id: supersedesAssessmentId,
            rescore_request_id: rescoreRequestId,
          }
        : {}),
      scorecard_version_id: activeScorecard.id,
      metric_results: scored.metricResults,
      // 0093: the rubric scale this row was scored on (4 since 2026-09-10;
      // pre-0093 rows carry 5). Readers project/display on the row's own scale.
      score_scale_max: scored.scoreScaleMax,
      weighted_score_5: scored.weightedScore5,
      scoring_status: scored.status,
      overall_score: scored.overallScore,
      // chk_assessments_recommendation admits only advance|hold|reject; a NULL
      // satisfies the CHECK. 'human_review' (incomplete evidence) is therefore
      // stored NULL in the column and preserved truthfully in `raw`.
      recommendation: scored.recommendation === 'human_review' ? null : scored.recommendation,
      // The v1 SCORING dimensions (english/tone/communication/motivation/summary)
      // are NULLABLE and left unset — a v2 row invents no v1 sub-scores. The two
      // cross-cutting integrity signals ARE populated (v1-shaped) when the
      // supplementary analysis found anything, so the candidate card can render
      // the résumé-conflicts and role-fit (matched skills / gaps / red flags)
      // sections for a v2 screening; omitted (columns stay null) when it found none.
      ...(integrity.roleFit ? { role_fit: integrity.roleFit } : {}),
      ...(resumeConflicts.length > 0
        ? { resume_conflicts: resumeConflicts }
        : {}),
      raw: scored, // full v2 object (mirrors v1's "raw = full result" contract)
      provenance: scoringProvenanceValue, // LLM-06 provenance — required, fail closed if missing
    };
  } else {
    // ── SCHEMA v1: legacy dimension scoring (UNCHANGED) ─────────────────
    // The provenance-aware call uses the configured provider's single
    // breaker-managed runner and returns the configured design-intent model for
    // immutable provenance.
    const { data: assessment, requestedModel: scoringModel } = await runClaudeJSONWithProvenance<Assessment>(
      buildAssessmentPrompt({
        roleTitle,
        requiredSkills,
        candidateName,
        transcript,
        resumeFacts,
        callTimestampIso,
      }),
      { model: env.deepseekScoringModel },
    );

    // Recompute overall_score + recommendation in code (transparent, tunable).
    // Screening-stage weights: soft skills + motivation dominate; role fit is light.
    const { overall, recommendation } = computeOverall(assessment);
    assessment.overall_score = overall;
    assessment.recommendation = recommendation;
    // M017: no resume on file means no resume conflicts, whatever the model
    // returned. Set on the object itself so `raw` (the stale-schema fallback
    // when the column is absent) agrees with the column.
    if (!resumeOnFile) assessment.resume_conflicts = [];

    // Build scoring provenance using the requested model.
    scoringProvenanceValue = scoringProvenance(scoringModel);
    recommendationValue = recommendation;
    assessmentForReturn = assessment;

    basePayload = {
      session_id: sessionId,
      candidate_id: session.candidate_id,
      english: assessment.english,
      tone: assessment.tone,
      communication: assessment.communication,
      motivation: assessment.motivation,
      role_fit: assessment.role_fit,
      resume_conflicts: assessment.resume_conflicts ?? [],
      overall_score: assessment.overall_score,
      recommendation: assessment.recommendation,
      summary: assessment.summary,
      raw: assessment, // full object (fallback if optional columns absent)
      provenance: scoringProvenanceValue, // LLM-06 provenance — required, fail closed if missing
    };
  }
  // 0044: passed ONLY for the phone path. The browser payload therefore has
  // exactly the keys it had before this migration, and the column default
  // (`browser`) applies to it — so `uq_assessments_phone_session`, which is
  // partial over `source = 'phone'`, cannot touch a browser row.
  if (isPhone) {
    basePayload.source = 'phone';
  }

  // 0072: a PARTIAL screening (phone disconnect). The flag is a first-class
  // column so a recruiter query can filter partials; the coverage/reason detail
  // rides in `raw` so no further columns are needed. Only ever set for the phone
  // path, and only when the caller declares it partial — a complete screening is
  // byte-identical to before. Written under a fallback so a database that has
  // not yet applied 0072's column still scores (the flag is best-effort, the
  // scorecard is not).
  const isPartial = isPhone && options?.partial === true;
  if (isPartial) {
    const partialMeta = {
      partial: true,
      covered: options?.covered ?? null,
      total: options?.total ?? null,
      disconnect_reason: options?.disconnectReason ?? 'disconnected',
    };
    basePayload.partial = true;
    // Attach to `raw` non-destructively: the full scoring object (v1 assessment
    // OR v2 result) is preserved and a `partial` block is added alongside it.
    basePayload.raw = { ...(basePayload.raw as Record<string, unknown>), partial: partialMeta };
  }

  // ── C3 (0114 §4): INTERVIEW-COVERAGE EVIDENCE GRADE ─────────────────
  // How much of the planned screening actually happened — graded per revision
  // and persisted for the PHONE path only (the browser insert payload stays
  // byte-identical; a browser row reads as NULL = decision). It decides what
  // the scorecard may be USED for (the candidate status below, the Ashby
  // gate in the observer), never whether it is produced. A RESCORE copies the
  // superseded revision's grade (it never upgrades an insufficient one) and
  // recomputes only when that revision has none or its read had failed.
  const candidateTurns = transcript.filter((turn) => turn.speaker !== 'bot').length;
  const evidence: EvidenceGrade = !isPhone
    ? gradeEvidence({
        source: 'browser',
        partial: false,
        candidateTurns,
        disconnectReason: null,
        measurement: null,
      })
    : isRescore
      ? await rescoreEvidence(sessionId, supersedesAssessmentId, candidateTurns)
      : gradeEvidence({
          source: 'phone',
          partial: isPartial,
          candidateTurns,
          disconnectReason: isPartial ? (options?.disconnectReason ?? 'disconnected') : null,
          // M036 lane E: a FIRST phone score may credit an answer S01 carried
          // onto the next boundary (master + PHONE_SCORE_CARRIED_ANSWERS).
          measurement: await readEvidenceMeasurement(sessionId, {
            carriedAnswers: phoneCarriedAnswerCreditEnabled({ channel: 'phone', isRescore }),
          }),
        });
  if (isPhone) {
    Object.assign(basePayload, evidenceColumns(evidence));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema
  // client returns loosely-typed rows; `row.id` is read below exactly as the
  // pre-Phase-4 code did.
  let row: any;

  if (isRescore) {
    // ── Phase 4: IMMUTABLE RESCORE insert ───────────────────────────────
    // A NEW revision row is inserted; the prior assessment is NEVER mutated or
    // deleted. Two partial unique indexes can raise a 23505 here, and we tell
    // them apart WITHOUT parsing a constraint name (which would rot on a rename
    // and match unrelated driver strings) — by reading back by request id:
    //   * uq_assessments_rescore_request — another caller with the SAME request
    //     id won the idempotency race; a row with our id now exists → return it
    //     unchanged (no new row, and none of the follow-on work runs).
    //   * uq_assessments_v2_session_revision — a concurrent revision took our
    //     (session_id, revision) slot; our id is NOT present, so re-read
    //     max(revision)+1 and the new latest, then retry. Bounded to a couple of
    //     attempts. Scoring is NOT repeated — only the insert is retried.
    const MAX_REVISION_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_REVISION_ATTEMPTS; attempt += 1) {
      const { data, error } = await supabase
        .from('assessments')
        .insert(basePayload)
        .select()
        .single();
      if (!error) {
        row = data;
        break;
      }
      // C3: a stale schema (0114 §4 not applied, or a stale PostgREST cache)
      // must not lose the rescore — drop the evidence columns and retry. The
      // grade still drives the status rule below from memory.
      if (stripEvidenceOnStaleSchema(basePayload, error)) continue;
      if (!isUniqueViolation(error)) throw new Error(error.message);
      const winner = await loadAssessmentByRescoreRequestId(rescoreRequestId!);
      if (winner) return winner; // idempotency race — another request won.
      const latest = await loadLatestRevisionAnySchema(sessionId);
      basePayload.revision = (latest?.maxRevision ?? 0) + 1;
      basePayload.supersedes_assessment_id = latest?.id ?? null;
    }
    // Exhausted the bounded retry against a persistent revision race. Nothing
    // was written; fail loudly rather than silently drop the rescore. The
    // caller may retry with the SAME request id — the idempotency read above
    // then adopts whichever revision eventually landed. The route maps this
    // stable code to a retryable 409.
    if (!row) throw new Error(ERR_RESCORE_REVISION_CONFLICT);
  } else {
    let { data, error: aErr } = await supabase
      .from('assessments')
      .insert(basePayload)
      .select()
      .single();

    // C3 (0114 §4): if the evidence_* columns are not in the schema (cache)
    // yet, retry WITHOUT them. The grade is recomputable and still drives the
    // status rule and the Ashby gate from memory; the scorecard is never lost.
    // `basePayload` itself is stripped so the fallbacks below cannot re-add it.
    if (aErr && stripEvidenceOnStaleSchema(basePayload, aErr)) {
      ({ data, error: aErr } = await supabase
        .from('assessments')
        .insert(basePayload)
        .select()
        .single());
    }

    // If optional communication/motivation columns haven't been migrated yet,
    // retry with those columns only.  Provenance is *never* dropped — it must
    // exist in the schema.  If the provenance column itself is missing, the
    // insert fails closed (the migration is a prerequisite).
    if (aErr && /(resume_conflicts|communication|motivation)/i.test(aErr.message)) {
      const { resume_conflicts, communication, motivation, ...base } = basePayload;
      ({ data, error: aErr } = await supabase
        .from('assessments')
        .insert(base)
        .select()
        .single());
    }
    // 0072: if the `partial` column has not been migrated yet, retry WITHOUT it.
    // The coverage/reason detail still lands because it also rides in `raw` (a
    // jsonb column that is always present), so a stale schema loses only the
    // filterable boolean, never the scorecard.
    if (aErr && /\bpartial\b/i.test(aErr.message)) {
      const { partial, ...base } = basePayload;
      ({ data, error: aErr } = await supabase
        .from('assessments')
        .insert(base)
        .select()
        .single());
    }
    // ── 0044: EXACTLY ONE phone assessment per session ──────────────────
    // `uq_assessments_phone_session` is the authority. Two concurrent phone
    // completions both reach this insert; one wins and one gets 23505, and the
    // loser must REUSE the winner's row rather than fail. That is what makes
    // "scored exactly once, and one writeback" true under concurrency, which
    // the pre-0044 `terminal_reason` flip could not manage — it ran AFTER the
    // insert and admitted its own TOCTOU race.
    //
    // The loser returns HERE, before the notification intent, the candidate
    // status update, the `terminal_reason` flip and the Ashby completion
    // observer — so none of those runs twice.
    if (aErr && isPhone && isUniqueViolation(aErr)) {
      const existing = await loadPhoneAssessment(sessionId);
      if (existing) return existing;
    }
    if (aErr) throw new Error(aErr.message);
    row = data;
  }

  // Phase 9 L4 (invariant 9): a recruiter notification intent is logged
  // IDEMPOTENTLY and only after the assessment row is successfully persisted.
  // The intent uses bounded IDs only (no contact data) and is a log — no
  // provider send exists. Assessment insert and intent insert are SEPARATE
  // Supabase calls; atomicity is NOT claimed (see phase9-operations.md). An
  // intent-insert failure therefore never fabricates a delivery and never
  // rolls back the already-persisted assessment — it is a documented
  // reconciliation residual (idempotent retry fills the gap).
  try {
    await insertNotificationIntent({
      idempotency_key: `assessment_ready:${row.id}`,
      kind: 'assessment_ready',
      candidate_id: session.candidate_id,
      consent_verified: false,
      payload: { session_id: sessionId, owner_id: session.owner_id ?? null },
    });
  } catch {
    // Best-effort log only — never fabricate delivery, never fail scoring.
  }

  // Phase 9 L4 (invariant 8): honor candidates.decision_use_blocked_at — the
  // assessment row (and its intent) stays truthful, but the candidate status
  // is NOT silently rewritten while an appeal blocks decision use. The status
  // before the appeal remains for human review (runbook documents this).
  // The block is a condition of the write itself, so there is no moment
  // between reading it and writing, and no read that can fail. The write never
  // throws: the assessment is saved, and the steps below must still run.
  let statusWriteErr: unknown = null;
  // C3: ONE status rule, keyed on INTERVIEW coverage, never overwriting a
  // human `advanced`.
  //   * insufficient evidence -> `screened`, and only from new/queued/
  //     screening: a thin or infra-killed call never moves a candidate a
  //     human (or an earlier full screening) already placed;
  //   * decision -> `rejected` ONLY when canAutoReject holds (a COMPLETE
  //     reject — a PROVISIONAL incomplete_evidence reject never qualifies —
  //     and, on the phone, a MEASURED answered*2 >= planned); otherwise
  //     `screened`, so a human confirms before the candidate is rejected.
  //   * 0125 (M013 D1/D3): a PHONE row whose candidate answered NONE of
  //     the planned questions — a MEASURED `evidence.answered === 0`, never
  //     an unmeasured null — was not screened at all. The status is left
  //     where it is (`screening`, set when the call started), and the
  //     phone assessment handler relabels the engagement
  //     failed/screening_abandoned through
  //     `relabel_zero_answer_phone_engagement`; when the engagement is
  //     completed LATER (the stranded sweep, or the C2-P5 late
  //     completion), 0125 §5c runs the same relabel inside that sweep, so
  //     every path converges on Abandoned. Browser rows (answered is
  //     always null) and unmeasured phone rows keep the rule above
  //     unchanged.
  if (evidence.grade === 'insufficient') {
    if (!(isPhone && evidence.answered === 0)) {
      ({ error: statusWriteErr } = await supabase
        .from('candidates')
        .update({ status: 'screened' })
        .eq('id', session.candidate_id)
        .in('status', ['new', 'queued', 'screening'])
        .neq('status', 'advanced')
        .is('decision_use_blocked_at', null));
    }
  } else {
    const terminalReject = canAutoReject({
      source: isPhone ? 'phone' : 'browser',
      recommendation: recommendationValue,
      scoringStatus: isProvisionalRecommendation ? 'incomplete_evidence' : null,
      evidence,
    });
    ({ error: statusWriteErr } = await supabase
      .from('candidates')
      .update({ status: terminalReject ? 'rejected' : 'screened' })
      .eq('id', session.candidate_id)
      .neq('status', 'advanced')
      .is('decision_use_blocked_at', null));
  }
  if (statusWriteErr) {
    assessmentLog.warn('unknown_event', { error_category: 'assessment_candidate_status_write_failed' });
  }

  // VOI-08: best-effort non-concurrent repeat guard — transition the session's
  // terminal_reason from conversation_complete to assessment_done AFTER a
  // successful assessment insert.  Concurrent calls still have a TOCTOU race
  // (no DB-level unique constraint on session_id in the assessments table),
  // but all non-concurrent repeat calls are now rejected by the preflight.
  // This is a bounded safe fix — no destructive migration required.
  // The card is saved, so a failed write is only logged: failing here would score the call a second time.
  await tryWrite('assessment_done_mark', supabase
    .from('call_sessions')
    .update({ terminal_reason: 'assessment_done' })
    .eq('id', sessionId)
    .eq('terminal_reason', 'conversation_complete'));

  // ── Ashby completion observer ─────────────────────────────────────────
  // This is the authoritative terminal path: we only reach here after the
  // eligibility guard above (a clean `completed`/`conversation_complete`
  // session, OR a 0072 worker-crash partial — `expired`/`grace_timeout` with a
  // caller-declared `partial:true`) and after the assessment row is durably
  // inserted, so an in-flight or arbitrarily-failed/cancelled session can never
  // be parked. For an Ashby-originated session the application link becomes
  // `writeback_pending` — screened, awaiting manual publication, because no
  // tenant-verified Ashby result sink exists. It publishes NOTHING: no
  // scorecard write, no stage move, no auto-reject.
  //
  // Deliberately best-effort with respect to scoring: `observeAshbyCompletion`
  // never throws, so a bookkeeping failure cannot discard a scored assessment.
  //
  // C3: an INSUFFICIENT-evidence row ("a thin call") gets its scorecard
  // written to Ashby marked as thin while ASHBY_THIN_SCORECARDS_ENABLED is on
  // (request 2A). With it off, the observer parks it with
  // `evidence_insufficient_review` and never enqueues the scorecard write.
  await observeAshbyCompletion(
    sessionId,
    {
      lookup: createAshbyLinkLookup(supabase as never),
      stores: createWorkflowStores(supabase as never),
    },
    { evidenceGrade: evidence.grade },
  );

  // ── POST-CALL CALLBACK BACKSTOP ─────────────────────────────────────
  // If the candidate asked for a callback and the in-call flow did NOT already
  // book one (a dropped call, an unparsed time, a candidate who hung up before
  // confirming), the scorer's extraction is our second chance to honour it.
  //
  // Four invariants, all enforced here:
  //   * PHONE ONLY. The browser path never asks for a callback and must not run
  //     any of this — its byte-identical payload is preserved above, and this
  //     block is gated on `isPhone`.
  //   * IDEMPOTENT. If a live appointment already exists for the engagement —
  //     which is exactly what an in-call `confirm` produced (engagement
  //     `scheduled`, a `scheduled`/`confirmed` row) — we skip. So an in-call
  //     booking is never doubled.
  //   * BEST-EFFORT. Everything is wrapped so a booking failure NEVER fails the
  //     assessment: the scorecard is the product, the backstop is a courtesy.
  //   * NO PII IN LOGS. Only bounded reason codes and the extracted flag.
  if (isPhone) {
    await bookPostCallCallbackBestEffort(sessionId, assessmentForReturn).catch(() => {
      // Unreachable — the helper never throws — but a second belt so a
      // programming error inside it can never discard a scored assessment.
    });
  }

  return { ...assessmentForReturn, id: row.id };
}

/**
 * Backstop refusals that leave a `phone_callback_recovery_required` audit row,
 * with the status itself as `metadata.reason`. `engagement_terminal` since the
 * backstop shipped; `slot_not_yet_eligible` and `daily_attempt_exists` since
 * 0114 (C5) — a callback the candidate asked for, at a time no dial can reach.
 * Typed against the RPC's own vocabulary so a rename breaks the build.
 */
const CALLBACK_RECOVERY_REASONS: ReadonlySet<string> = new Set<SchedulePhoneAppointmentStatus>([
  'engagement_terminal',
  'slot_not_yet_eligible',
  'daily_attempt_exists',
]);

/**
 * Book a system-deferral callback from the scorer's post-call extraction, if
 * and only if the candidate asked for one and no live appointment already
 * exists for the engagement. Phone-only caller. NEVER throws — every failure is
 * logged and swallowed so scoring is never disturbed.
 */
async function bookPostCallCallbackBestEffort(
  sessionId: string,
  assessment: Assessment,
): Promise<void> {
  try {
    const callback = assessment.callback;
    if (!callback || callback.wants_callback !== true) return;
    const requestedIso = callback.requested_at_iso;
    if (typeof requestedIso !== 'string' || requestedIso.trim() === '') {
      assessmentLog.info('unknown_event', { error_category: 'callback_backstop_no_time' });
      return;
    }
    const startsAt = new Date(requestedIso);
    if (Number.isNaN(startsAt.getTime())) {
      assessmentLog.info('unknown_event', { error_category: 'callback_backstop_bad_time' });
      return;
    }

    // Resolve the engagement from the session. `phone_engagements.session_id` is
    // the link the dialer set; `version` gates the schedule RPC's optimistic
    // update. Read only what the RPC needs.
    const { data: engagement, error: eErr } = await supabase
      .from('phone_engagements')
      .select('id,version')
      .eq('session_id', sessionId)
      .maybeSingle();
    if (eErr || !engagement?.id) {
      assessmentLog.info('unknown_event', { error_category: 'callback_backstop_no_engagement' });
      return;
    }
    const engagementId = engagement.id as string;

    // IDEMPOTENCY. A live (`scheduled`/`confirmed`) appointment already booked
    // for this engagement — the in-call confirm, or a prior backstop run — means
    // the callback is already owned. Skip rather than double-book.
    const readStore = createPhoneReadStore(supabase as never);
    const existing = await readStore.getLiveAppointmentForEngagement(engagementId);
    if (existing) {
      assessmentLog.info('unknown_event', { error_category: 'callback_backstop_already_booked' });
      return;
    }

    const endsAt = new Date(startsAt.getTime() + PHONE_VOICE_CALLBACK_DURATION_SECONDS * 1000);
    const stores = createPhoneStores(supabase as never);
    const result = await stores.scheduleAppointment({
      engagementId,
      startsAt,
      endsAt,
      source: 'system_deferral',
      actorId: PHONE_SYSTEM_ACTOR,
      // The version we just read. A concurrent booking that moves the version
      // makes this a no-op (`version_conflict`), which is the safe outcome:
      // whoever won already booked, and this backstop must not clobber it.
      expectedVersion: (engagement.version as number | null) ?? null,
      now: new Date(),
    });
    // `ok`/`ok_prereqs_pending` booked; `appointment_exists` means the RPC's own
    // one-live guard caught a race we didn't (still success, not a failure);
    // everything else (window_closed, slot_in_past, version_conflict, …) is a
    // truthful refusal we simply report — the candidate's request is on record
    // in the scorecard regardless.
    if (result.status === 'ok' || result.status === 'ok_prereqs_pending' || result.status === 'appointment_exists') {
      assessmentLog.info('unknown_event', { error_category: `callback_backstop_${result.status}` });
    } else {
      assessmentLog.warn('unknown_event', { error_category: `callback_backstop_refused_${result.status}` });
      if (CALLBACK_RECOVERY_REASONS.has(result.status)) {
        // Durable, PII-free operator visibility. The ordinary appointment RPC
        // correctly refuses to resurrect a terminal engagement, and (0114, C5)
        // refuses a slot no dial could honour — one before the engagement's
        // own `next_eligible_at`, or on an IST day whose dials are spent.
        // Losing the candidate's explicit request in a transient log would be
        // worse, so each leaves a recovery record naming the refusal.
        await tryWrite('callback_recovery_audit', supabase.from('audit_events').insert({
          actor_id: PHONE_SYSTEM_ACTOR,
          actor_type: 'system',
          action: 'phone_callback_recovery_required',
          target_type: 'call_session',
          target_id: sessionId,
          result: 'failure',
          metadata: { reason: result.status, engagement_id: engagementId },
        }));
      }
    }
  } catch {
    // A read error, an RPC error, a driver hiccup — none of it may disturb the
    // assessment. Log a bare code and move on.
    assessmentLog.warn('unknown_event', { error_category: 'callback_backstop_error' });
  }
}

/**
 * True when this session belongs to the PHONE channel, decided from the
 * deterministic room name `phone-<sessionId>` that the dialer provisions and
 * `start_phone_assessment` verifies before it will bind anything.
 *
 * Matched on the prefix only. A UUID check would be a second copy of a format
 * rule that already lives in two places, and this is not a security boundary —
 * the binding is enforced in SQL; this decides which partition a row lands in.
 */
function isPhoneSession(externalCallId: unknown): boolean {
  return typeof externalCallId === 'string' && externalCallId.startsWith('phone-');
}

/**
 * A PostgREST unique-violation, identified by SQLSTATE rather than by message
 * text. Matching on the message would also match a driver string that merely
 * mentions the constraint, and would stop matching the moment the constraint
 * is renamed.
 */
function isUniqueViolation(error: { code?: string | null } | null | undefined): boolean {
  return error?.code === '23505';
}

/**
 * C3: the stale-schema insert fallback. When the insert failed because an
 * `evidence_*` column is unknown (PGRST204 / 42703, or any message naming
 * one), strip the four evidence columns from the payload IN PLACE and report
 * true so the caller retries. Returns false — and changes nothing — for any
 * other error, or when the payload carries no evidence column (browser).
 */
function stripEvidenceOnStaleSchema(
  payload: Record<string, unknown>,
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  if (!error) return false;
  if (!EVIDENCE_COLUMN_NAMES.some((name) => name in payload)) return false;
  const message = typeof error.message === 'string' ? error.message : '';
  if (!/evidence_/i.test(message)) return false;
  for (const name of EVIDENCE_COLUMN_NAMES) delete payload[name];
  assessmentLog.warn('unknown_event', {
    error_category: 'assessment_evidence_columns_missing',
    error_type: isMissingColumnError(error) ? String(error.code) : 'message_match',
  });
  return true;
}

/**
 * C3: the coverage read for one PHONE session — the plan's question count and
 * the per-boundary dispositions (0086). Retried ONCE; a second failure
 * resolves to `read_failed`, which grades a partial call
 * `insufficient/evidence_read_failed` (fail closed: the card is marked as a
 * thin call in Ashby, or withheld while ASHBY_THIN_SCORECARDS_ENABLED is off,
 * and the candidate is not moved, rather than graded on a guess).
 */
async function readEvidenceMeasurement(
  sessionId: string,
  options: { readonly carriedAnswers?: boolean } = {},
): Promise<EvidenceMeasurement | 'read_failed'> {
  // M036 lane E: the carried-answer credit also needs each row's position,
  // source id (to skip 0086 coverage rows) and turn count. Off: the read is
  // the unchanged single-column select.
  const carried = options.carriedAnswers === true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data: plan, error: planError } = await supabase
        .from('phone_session_plans')
        .select('question_count')
        .eq('session_id', sessionId)
        .maybeSingle();
      if (planError) continue;
      const { data: rows, error: rowsError } = await supabase
        .from('phone_session_progress')
        .select(carried ? 'disposition,question_index,source_event_id,turn_count' : 'disposition')
        .eq('session_id', sessionId);
      if (rowsError) continue;
      const list = Array.isArray(rows) ? (rows as Array<{ disposition?: unknown }>) : [];
      const planned = (plan as { question_count?: unknown } | null)?.question_count;
      return {
        planned: typeof planned === 'number' ? planned : null,
        progressRows: list.length,
        answeredRows: list.filter(
          (r) => typeof r.disposition === 'string' && ANSWERED_DISPOSITIONS.includes(r.disposition),
        ).length + (carried ? carriedAnswerOwners(list).length : 0),
        nullDispositionRows: list.filter((r) => r.disposition == null).length,
      };
    } catch {
      // retry once, then fail closed below
    }
  }
  assessmentLog.warn('unknown_event', { error_category: 'assessment_evidence_read_failed' });
  return 'read_failed';
}

/**
 * C3: the evidence grade of a PHONE rescore. COPIED from the superseded latest
 * revision — a rescore re-reads the same interview, so its coverage cannot
 * change, and copying is what guarantees a rescore never upgrades an
 * insufficient row. Recomputed ONLY when that revision carries no grade (a
 * pre-0114 row, or the column is missing) or its read had failed, using the
 * revision's STORED `partial` and `raw.partial.disconnect_reason` — never the
 * rescore caller's options.
 */
async function rescoreEvidence(
  sessionId: string,
  supersedesAssessmentId: string | null,
  candidateTurns: number,
): Promise<EvidenceGrade> {
  let prior: Record<string, unknown> | null = null;
  if (supersedesAssessmentId) {
    const withEvidence = await supabase
      .from('assessments')
      .select('evidence_grade,evidence_reason,evidence_answered,evidence_planned,partial,raw')
      .eq('id', supersedesAssessmentId)
      .maybeSingle();
    if (!withEvidence.error) {
      prior = (withEvidence.data as Record<string, unknown> | null) ?? null;
    } else if (isMissingColumnError(withEvidence.error)) {
      const legacy = await supabase
        .from('assessments')
        .select('partial,raw')
        .eq('id', supersedesAssessmentId)
        .maybeSingle();
      if (legacy.error) {
        return { grade: 'insufficient', reason: 'evidence_read_failed', answered: null, planned: null };
      }
      prior = (legacy.data as Record<string, unknown> | null) ?? null;
    } else {
      return { grade: 'insufficient', reason: 'evidence_read_failed', answered: null, planned: null };
    }
  }
  const priorGrade = parseEvidenceGrade(prior?.evidence_grade);
  const priorReason = parseEvidenceReason(prior?.evidence_reason);
  if (priorGrade !== null && priorReason !== null && priorReason !== 'evidence_read_failed') {
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    return {
      grade: priorGrade,
      reason: priorReason,
      answered: num(prior?.evidence_answered),
      planned: num(prior?.evidence_planned),
    };
  }
  const partial = prior?.partial === true;
  const rawPartial = (prior?.raw as { partial?: { disconnect_reason?: unknown } } | null | undefined)?.partial;
  const disconnectReason =
    typeof rawPartial?.disconnect_reason === 'string' ? rawPartial.disconnect_reason : null;
  return gradeEvidence({
    source: 'phone',
    partial,
    candidateTurns,
    disconnectReason: partial ? (disconnectReason ?? 'disconnected') : null,
    measurement: await readEvidenceMeasurement(sessionId),
  });
}

/**
 * Read back the ORIGINAL phone assessment that already exists for this session.
 *
 * Returns `null` when there is none — the caller must then fail rather than
 * invent a success. Scoped to `revision = 1` deliberately: the reuse must land
 * on the original first-score winner, and that is exactly the row
 * `uq_assessments_phone_session` admits (partial over `source = 'phone' AND
 * revision = 1`, 0088). Once a phone session has been rescored it carries two or
 * more `source = 'phone'` rows, so a `maybeSingle()` WITHOUT the revision filter
 * would error on the multiple rows and break the idempotent reuse; the filter
 * makes the read deterministic — at most one row can satisfy it.
 */
async function loadPhoneAssessment(
  sessionId: string,
): Promise<(Assessment & { id: string }) | null> {
  const { data, error } = await supabase
    .from('assessments')
    .select('id,raw')
    .eq('session_id', sessionId)
    .eq('source', 'phone')
    .eq('revision', 1)
    .maybeSingle();
  if (error || !data?.id) return null;
  const raw = (data.raw ?? null) as Assessment | null;
  if (!raw) return null;
  return { ...raw, id: data.id as string };
}

/**
 * Phase 4: read back the assessment already recorded under a rescore request
 * id, if any. `uq_assessments_rescore_request` is partial over
 * `rescore_request_id is not null` and admits at most one row, so `maybeSingle`
 * is exact. Returns null when the id has not been used — the caller then scores
 * a fresh revision. A read error also resolves to null: the idempotency read is
 * an OPTIMISATION (it avoids re-scoring the common retry), and the insert-time
 * 23505 handling is the authoritative backstop, so a transient read failure
 * here never risks a duplicate — the unique index still forces the reuse.
 */
async function loadAssessmentByRescoreRequestId(
  rescoreRequestId: string,
): Promise<(Assessment & { id: string }) | null> {
  const { data, error } = await supabase
    .from('assessments')
    .select('id,raw')
    .eq('rescore_request_id', rescoreRequestId)
    .maybeSingle();
  if (error || !data?.id) return null;
  const raw = (data.raw ?? null) as Assessment | null;
  if (!raw) return null;
  return { ...raw, id: data.id as string };
}

/**
 * Phase 4 (rev-collision fix): the current maximum revision for a session across
 * ALL schema versions, and the id of that latest row. Used to compute the next
 * immutable rescore revision (max + 1) and its supersede pointer.
 *
 * ALL schema versions on purpose — NOT `schema_version = 2` only. A phone
 * session first scored as v1 carries a `revision = 1` row; scoping the max to v2
 * would ignore it, recompute revision 1, and collide forever with
 * `uq_assessments_phone_session` (partial over `source = 'phone' AND revision =
 * 1`). Advancing off the all-schema max sends the v1-origin rescore to revision
 * 2 — clear of both that phone index and `uq_assessments_v2_session_revision`.
 *
 * Ordered by revision desc then created_at desc, so the single row returned is
 * the highest revision and, among any ties, the newest. Null when the session
 * has no assessment yet — the rescore then writes revision 1 with no supersede.
 */
async function loadLatestRevisionAnySchema(
  sessionId: string,
): Promise<{ id: string; maxRevision: number } | null> {
  const { data, error } = await supabase
    .from('assessments')
    .select('id,revision,created_at')
    .eq('session_id', sessionId)
    .order('revision', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.id || typeof data.revision !== 'number') return null;
  return { id: data.id as string, maxRevision: data.revision as number };
}

// ── Weighted overall score (screening-stage; tune here) ──────────────
// Soft skills + motivation dominate; role fit is a light signal (depth → R1).
const WEIGHTS = {
  communication: 0.50,
  motivation: 0.20,
  tone: 0.10,
  role_fit: 0.20,
};

function clamp10(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(10, v));
}
function mean(nums: unknown[]): number {
  if (!nums.length) return 0;
  return nums.reduce<number>((a, b) => a + clamp10(b), 0) / nums.length;
}

export function computeOverall(a: Assessment): {
  overall: number;
  recommendation: 'advance' | 'hold' | 'reject';
} {
  const toneScore = mean([a.tone?.clarity, a.tone?.confidence, a.tone?.professionalism]);
  const commScore = clamp10(a.communication?.score);
  const motivScore = clamp10(a.motivation?.score);
  const roleFitScore = clamp10(a.role_fit?.score);

  const weighted =
    commScore * WEIGHTS.communication +
    motivScore * WEIGHTS.motivation +
    toneScore * WEIGHTS.tone +
    roleFitScore * WEIGHTS.role_fit;

  const overall = Math.round(weighted * 10); // 0-10 → 0-100
  const recommendation = overall >= 65 ? 'advance' : overall >= 45 ? 'hold' : 'reject';
  return { overall, recommendation };
}
