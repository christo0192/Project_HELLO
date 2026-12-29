import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { logDbError, tryWrite } from '../lib/db-checked.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { lexyBookingState } from '../integrations/whatsapp/lexy-sender.js';
import { messageIdsOf, whatsappPanelLexy, whatsappPanelThreads } from '../integrations/whatsapp/render.js';
import { createSupabaseWhatsappStaffStore } from '../integrations/whatsapp/store.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { validateQuery, validateParams, validateBody } from '../lib/validation.js';
import {
  listCandidatesQuerySchema,
  candidateIdParamSchema,
  manualPhoneCallBodySchema,
  phoneRescreenBodySchema,
  phoneTestGateBodySchema,
  phoneVerificationBodySchema,
  phoneCandidateAppointmentCreateSchema,
  phoneCandidateAppointmentPatchSchema,
  candidatePhoneAttemptsQuerySchema,
} from '../schemas/candidates.js';
import { phoneAppointmentCancelSchema } from '../schemas/phone-api.js';
import { idParamSchema, uuidSchema } from '../schemas/common.js';
import { hasFullAccess, isOwnerLimited, ownerFilterOf, requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { candidateScope } from '../lib/candidate-scope.js';
import { redactCandidatePhone } from '../lib/candidate-phone.js';
import { parseScoredQuery, readScoredCandidates } from '../lib/candidate-scored.js';
import { createScoredReads } from '../lib/candidate-scored-reads.js';
import { loadCandidatePhoneProgress, phoneProgressFields } from '../lib/candidate-phone-progress.js';
import { attemptConsentStage, loadLegConsentFacts, NO_LEG_CONSENT_FACTS } from '../lib/attempt-consent-stage.js';
import {
  attemptLegTiming,
  sessionRecordedFacts,
  withoutRecordingFacts,
  type AttemptLegTiming,
  type AttemptLegTimingRow,
  type SessionRecordedFacts,
} from '../lib/attempt-leg-timing.js';
import { createLogger } from '../lib/logger.js';
import { logReviewMarksUnavailable, readPhoneMarks, type ReviewMark } from '../lib/review-marks.js';
import { readAllPages } from '../lib/id-batches.js';
import {
  buildCandidateListRow,
  latestAssessmentByCandidate,
  loadAssessmentRows,
  loadLinkFacts,
  loadListRubrics,
  loadListTaDecisions,
  loadListAshbyPositions,
  loadListLeadLanes,
  loadListTaPriorityBands,
  resolveIntakeType,
  withoutR1Assessments,
  type AshbyJobStatus,
  type IntakeType,
  type LatestAssessment,
  type CandidateListRow,
  type ListCandidateRow,
  type ListEnrichment,
  type ListLinkFacts,
  type Recommendation,
} from '../lib/candidate-list-enrichment.js';
import { scheduleCandidateFactsShadow } from '../lib/candidate-facts/shadow.js';
import { isTaDecisionEnabled } from '../lib/candidate-ta-decision.js';
import { isTaPriorityServed } from '../lib/candidate-list-query.js';
import { registerCandidateListRoutes } from './candidate-list.js';
import { projectIntakeType } from '../integrations/ashby/candidate-workflow.js';
import { loadCandidateRoleTitle, readSessionWordCounts } from '../lib/candidate-detail-reads.js';
import { candidateWordCountMode } from '../lib/read-paths-config.js';
import { wake } from '../lib/wake-bus.js';
import { sessionsBetweenCalls } from '../lib/phone-session-between-calls.js';
import { readHikuConfig } from '../lib/hiku/config.js';
import { createSupabaseReviewLoader } from '../lib/hiku/review/load.js';
import { createSupabaseReviewDb } from '../lib/hiku/review/store.js';
import { currentReviewerPromptSha, reviewPageView } from '../lib/hiku/review/page.js';
import { isR1PublicBookingEngagementRefusal } from '../integrations/ashby/orchestration.js';
import { enqueueNumberSavedCheck } from '../integrations/ashby/profile-queue.js';
import { Queue } from '../lib/queue/index.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';

// M045 S9: the list enrichment lives in lib/candidate-list-enrichment.ts, shared with the list read
// model's refresher. These were declared here; tests and callers still import them from this module.
export {
  projectResumeReview,
  resolveIntakeType,
  type AshbyJobStatus,
  type IntakeType,
  type ResumeReview,
} from '../lib/candidate-list-enrichment.js';
import { loadRoleRubricMetrics, type RubricMetric, type RubricRpcClient } from '../lib/candidate-rubric.js';

const candidateLogger = createLogger('candidates');

/**
 * 0144 (M035 S12 fix round F4): the 409 a phone request or a slot booking gets
 * for a candidate the public R1 booking page imported. Such a candidate is
 * never phone-screened (owner rule), so the refusal is permanent.
 */
export const NOT_PHONE_SCREENED = 'not_phone_screened';

/** Resolve visibility before any phone-cycle or appointment read. */
async function candidateVisibleToRecruiter(
  candidateId: string,
  user: { id: string; appRole: 'admin' | 'interviewer' | 'viewer' } | undefined,
): Promise<boolean> {
  let query = supabase.from('candidates').select('id,owner_id').eq('id', candidateId);
  const ownerId = ownerFilterOf(user);
  if (ownerId !== null) query = query.eq('owner_id', ownerId);
  const { data, error } = await query.maybeSingle();
  return !error && Boolean(data);
}

function rpcStatus(data: unknown): string {
  return data && typeof data === 'object' && 'status' in data
    ? String((data as { status?: unknown }).status)
    : 'unknown_status';
}

// 0114 (C6): request_phone_rescreen's `prerequisite_status` (the status
// ensure_ashby_phone_engagement returned for the child). A stable code, never
// PII. null when absent or not a string: a replay that evaluated nothing, or a
// database that predates 0114.
function prerequisiteStatus(data: unknown): string | null {
  const v = data && typeof data === 'object'
    ? (data as { prerequisite_status?: unknown }).prerequisite_status
    : undefined;
  return typeof v === 'string' ? v : null;
}

// The ensure statuses that leave a child gate-armable (0081 arms only
// `eligible` or a due `scheduled` engagement).
const TEST_GATE_ARMABLE_PREREQUISITES: ReadonlySet<string> = new Set([
  'eligible',
  'scheduled_next_window',
]);

// 0114 (C8). This route module deliberately does not import the phone screening
// package (a structural boundary), so the two §6 vocabularies it acts on are
// restated here and pinned to the domain rpc-contract module
// (`PHONE_DUPLICATE_APPLICATION_STATUS`, `RELEASE_PHONE_IDENTITY_HOLD_STATUSES`)
// and to the 0114 bodies by phone-0114-identity-api.test.ts.
const PHONE_DUPLICATE_APPLICATION_STATUS = 'duplicate_application';
const RELEASE_PHONE_IDENTITY_HOLD_STATUSES: readonly string[] = [
  'ok', 'actor_required', 'invalid_request', 'not_found', 'not_held',
];

const PHONE_ATTEMPT_HISTORY_MAX = 50;

type AttemptHistoryCursor = { admitted_at: string; id: string };

function encodeAttemptHistoryCursor(cursor: AttemptHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeAttemptHistoryCursor(value: string | undefined): AttemptHistoryCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<AttemptHistoryCursor>;
    if (typeof parsed.admitted_at !== 'string') return null;
    const admittedAt = new Date(parsed.admitted_at);
    // Cursors are produced by this route. Requiring the canonical UTC form
    // prevents Date.parse-accepted text from being interpolated into a
    // PostgREST filter as raw syntax.
    if (!Number.isFinite(admittedAt.getTime()) || admittedAt.toISOString() !== parsed.admitted_at) return null;
    if (typeof parsed.id !== 'string' || !uuidSchema.safeParse(parsed.id).success) return null;
    return { admitted_at: admittedAt.toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

/**
 * The attempt columns the per-leg timing reads (0125). Selected by the history
 * and by the candidate detail's session roll-up so both state the same facts.
 * `egress_id` only tells a worker recording apart, and `lease_expires_at` only
 * whether a completed session's end bounds a later-reclaimed leg; neither is
 * ever returned.
 */
const ATTEMPT_LEG_TIMING_COLUMNS =
  'observed_ended_at,recording_started_at_ms,recording_duration_ms,recording_tail_flushed,egress_id,lease_expires_at';

/**
 * At most this many legs are read for one candidate's session roll-up. A read
 * that returns more may be truncated, so the roll-up is reported as unknown
 * (null) rather than a confident short total.
 */
const SESSION_LEG_READ_CAP = 500;

const NULL_SESSION_RECORDED_FACTS: SessionRecordedFacts = Object.freeze({
  recorded_total_sec: null,
  recorded_legs: null,
  recorded_unknown_legs: null,
  connected_complete: null,
  connected_total_sec: null,
  connected_unobserved_legs: null,
  connected_detected_legs: null,
  connected_open_legs: null,
});

/**
 * M013 S02 (T07): the per-session header facts, from the session's phone legs
 * (`session_id` or `recording_session_id` = the session). ONE bounded read for
 * every session of the candidate, plus the legs' ledger facts (a reconciler-
 * detected end is not an exact end) and the sessions' recording lifecycle.
 * A leg whose audio was erased, revoked, quarantined or latched failed adds
 * nothing to the recorded total (review, S02): the header must never count
 * audio the Review tab cannot play. Never rejects: a failed or possibly
 * truncated read returns null, and every session then reports the facts as
 * unknown rather than a confident short total. A session with no legs (a
 * browser session) gets all-null facts.
 */
async function loadSessionRecordedFacts(sessionIds: readonly string[]): Promise<Map<string, SessionRecordedFacts> | null> {
  const ids = sessionIds.filter((id) => uuidSchema.safeParse(id).success);
  const facts = new Map<string, SessionRecordedFacts>();
  if (ids.length === 0) return facts;
  try {
    const list = ids.join(',');
    const { data, error } = await supabase
      .from('phone_call_attempts')
      .select(`id,session_id,recording_session_id,admitted_at,answered_at,ended_at,state,abandon_reason,outcome_class,recording_object_key,recording_ready,recording_size_bytes,recording_content_type,recording_quarantined,recording_deleted_at,egress_status,${ATTEMPT_LEG_TIMING_COLUMNS}`)
      .or(`session_id.in.(${list}),recording_session_id.in.(${list})`)
      .order('admitted_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(SESSION_LEG_READ_CAP + 1);
    if (error || !Array.isArray(data) || data.length > SESSION_LEG_READ_CAP) return null;
    const rows = data as Array<AttemptLegTimingRow & {
      id?: string;
      session_id?: string | null;
      recording_session_id?: string | null;
      recording_quarantined?: boolean | null;
      recording_deleted_at?: string | null;
    }>;
    const legFacts = await loadLegConsentFacts(
      rows.map((raw) => raw.id).filter((id): id is string => typeof id === 'string'),
    );
    if (!legFacts) return null;
    // The sessions' recording lifecycle: erased, revoked or quarantined audio
    // is not counted. A failed read is unknown, never a confident total.
    const blockedSessions = new Set<string>();
    // A completed session's end bounds its legs (0125 §3a): every leg end is
    // capped at it, a leg answered after it is left out, and a leg the reclaim
    // ended only after it counts up to it when the worker completed the
    // session (see attempt-leg-timing.ts for the one stricter case).
    const completedSessionEnd = new Map<string, string>();
    const lifecycle = await supabase
      .from('call_sessions')
      .select('id,status,ended_at,recording_revoked_at,recording_quarantined,recording_deleted_at')
      .in('id', ids)
      .limit(ids.length);
    if (lifecycle.error) return null;
    for (const raw of (Array.isArray(lifecycle.data) ? lifecycle.data : []) as Array<Record<string, unknown>>) {
      if (typeof raw.id !== 'string') continue;
      if (typeof raw.recording_revoked_at === 'string'
        || typeof raw.recording_deleted_at === 'string'
        || raw.recording_quarantined === true) {
        blockedSessions.add(raw.id);
      }
      if (raw.status === 'completed' && typeof raw.ended_at === 'string') {
        completedSessionEnd.set(raw.id, raw.ended_at);
      }
    }
    const legsBySession = new Map<string, AttemptLegTiming[]>();
    for (const raw of rows) {
      const ref = raw.session_id ?? raw.recording_session_id;
      if (typeof ref !== 'string') continue;
      const legs = legsBySession.get(ref) ?? [];
      const timing = attemptLegTiming({
        ...raw,
        end_detected_by_sweep: typeof raw.id === 'string' && legFacts.get(raw.id)?.endDetectedBySweep === true,
        session_ended_at: completedSessionEnd.get(ref) ?? null,
      });
      const audioWithheld = blockedSessions.has(ref)
        || raw.recording_quarantined === true
        || typeof raw.recording_deleted_at === 'string';
      legs.push(audioWithheld ? withoutRecordingFacts(timing) : timing);
      legsBySession.set(ref, legs);
    }
    for (const id of ids) facts.set(id, sessionRecordedFacts(legsBySession.get(id) ?? []));
    return facts;
  } catch {
    return null;
  }
}

export const candidatesRouter = Router();

/**
 * Hard ceiling on candidate pages for one list or summary read: 50 pages of
 * POSTGREST_MAX_ROWS is 50,000 candidates. Beyond it the read reports an error
 * rather than a silently short list.
 */
const CANDIDATE_MAX_PAGES = 50;

/** The rows with each `id` once, keeping the first occurrence and the order. */
function uniqueById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
}

/**
 * The detail's `intake_type`: ONE bounded read of the candidate's newest Ashby
 * link (the same `updated_at` rule as the list), then `resolveIntakeType`.
 * Never rejects: a failed read degrades to null, the list's contract.
 *
 * `applicationLinkId` narrows the read to that one link. The scoped review
 * shell is addressed by a link and describes THAT application, as its workflow
 * card does, never the candidate's newest one.
 *
 * The caller must already have authorized `candidateId`; this adds no scope.
 */
export async function loadCandidateIntakeType(
  candidateId: string,
  resumeId: unknown,
  applicationLinkId?: string,
): Promise<IntakeType | null> {
  try {
    let q = supabase
      .from('ashby_application_links')
      .select('intake_type')
      .eq('provider', 'ashby')
      .eq('candidate_id', candidateId);
    if (applicationLinkId) q = q.eq('id', applicationLinkId);
    const { data, error } = await q
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return null;
    const newest = data as { intake_type?: unknown } | null;
    return resolveIntakeType(newest ? { intakeType: projectIntakeType(newest.intake_type) } : null, resumeId);
  } catch {
    return null;
  }
}

/** The columns the list reads off `candidates`: each row is answered as read, less two fields. */
export const LIST_CANDIDATE_COLUMNS =
  'id,name,email,phone_e164,phone_valid,skills,experience_years,status,role_id,created_at,decision_use_blocked_at,resume_id';

/**
 * The list's enrichment of rows already read and authorized: exactly what
 * `GET /api/candidates` answers for them, for this role. `ok: false` is the
 * list's 503 (the assessments or the R1 exclusion could not be read: never a
 * list of candidates who all look unassessed). Every other read degrades as
 * the list always has. Exported for the read model's complete comparison
 * (lib/candidate-facts/compare-all.ts), which checks the stored facts against
 * this, the code the list itself runs.
 *
 * The caller must pass ONLY rows it has already authorized: the reads below are
 * keyed by these ids and add no scope of their own.
 */
export async function enrichCandidateListRows(
  rows: ListCandidateRow[],
  role: string | null | undefined,
): Promise<{ ok: true; rows: CandidateListRow[] } | { ok: false }> {
  // The latest assessment per candidate, read in id batches. A failed read is
  // a 503, never a list of candidates who all look unassessed.
  let latest = new Map<string, LatestAssessment>();
  const ids = rows.map((r) => r.id);
  if (ids.length > 0) {
    const assessments = await loadAssessmentRows(ids);
    if (assessments === null) return { ok: false };
    const phoneOnly = await withoutR1Assessments(assessments);
    if (phoneOnly === null) return { ok: false };
    latest = latestAssessmentByCandidate(phoneOnly.rows);
  }

  // One bounded query per batch of ID_BATCH_SIZE candidates — an `in (...)`
  // over the same candidate set the assessments read uses, with the ingestion
  // state embedded. Not a per-row lookup: 500 candidates issue five reads.
  //
  // A failure here degrades to `null` rather than failing the list: the
  // resume-review column is strictly additive diagnostic information, and the
  // candidate list must not stop working because the Ashby tables are
  // unavailable. The intake type (M017) and the Ashby job state ride on the
  // same read and degrade the same way (lib/candidate-list-enrichment.ts,
  // `loadLinkFacts`, holds the reads and says how each one degrades).
  const loadResumeReview = (): Promise<ListLinkFacts> => loadLinkFacts(ids);

  // Phone progress (dial count, latest engagement state, allowlisted reason,
  // last dial), alongside the links read. One query per 100 ids, over the
  // SAME authorized candidate set, so its scope is inherited.
  // It never rejects: a failed or possibly-truncated read reports
  // `dial_count: null` (unknown), never a confident 0. Not read at all while
  // PHONE_SCREENING_ENABLED is off, like every other phone route.
  //
  // Reviewed / Not reviewed (0171), in the same round trip: the mark on each candidate's latest phone
  // screening, the session of the scorecard the row already shows (the session the candidate's page
  // marks). One id-batched read of the marks. A failed read leaves the three review fields off EVERY row,
  // so the web shows no review filter rather than a list where everything looks unreviewed.
  const reviewSessions = [...latest.values()].map((la) => la.session_id).filter((id): id is string => id !== null);
  // rubric filter (0183): `rubrics` rides on the same round trip.
  // TA decision (0198): so does the TA decision under each shown recommendation (one RPC per 500
  // sessions); not read at all while CANDIDATE_TA_DECISION is off. A failed read leaves `ta_decision`
  // off every row, so the web hides the TA group rather than calling everyone untracked.
  // Candidate groups (0207): where each application stands in Ashby (one RPC per 500 candidates). A failed
  // read leaves `group` / `group_sub` off every row, so the web works them out itself rather than trust a
  // group computed without the position.
  // Lead lanes (0218): one RPC per 500 candidates; a failed read (a database before 0218) leaves `lead_lane`
  // off every row, so the web hides the lane filter.
  // Review priority (0244): one RPC per 500 candidates, only while TA_PRIORITY_ENABLED is on and the TA decision
  // is served; a failed read (a database before 0244) leaves `ta_priority` off every row.
  const [links, phoneProgress, reviewMarks, rubrics, taDecisions, positions, leadLanes, taPriorities] = await Promise.all([
    loadResumeReview(),
    loadCandidatePhoneProgress(ids),
    readPhoneMarks(supabase, reviewSessions) as Promise<Map<string, ReviewMark> | null>,
    loadListRubrics(latest, rows), // rubric filter (0183)
    isTaDecisionEnabled() ? loadListTaDecisions(latest, rows) : Promise.resolve(undefined), // TA decision (0198)
    loadListAshbyPositions(ids), // candidate groups (0207)
    loadListLeadLanes(ids), // lead lanes (0218)
    isTaPriorityServed() ? loadListTaPriorityBands(ids) : Promise.resolve(undefined), // review priority (0244)
  ]);
  if (reviewMarks === null) logReviewMarksUnavailable('candidate_list');

  const enrichment: ListEnrichment = { ...links, latest, phoneProgress, reviewMarks, rubrics, taDecisions, positions, leadLanes, taPriorities }; // rubric filter (0183): rubrics; TA decision (0198): taDecisions; groups (0207): positions; 0218: leadLanes; 0244: taPriorities
  return { ok: true, rows: rows.map((row) => buildCandidateListRow(row, enrichment, role)) };
}

// List candidates (optionally by role) — viewer and above.
// Every staff role sees every candidate (lib/rbac.ts isOwnerLimited). Each row is
// enriched with the latest assessment recommendation + score (nullable),
// suppressed to null while the candidate is under a decision-use block.
candidatesRouter.get('/', requireRole('viewer'), validateQuery(listCandidatesQuerySchema), async (req, res, next) => {
  // Paged past PostgREST's row cap, which would otherwise drop every candidate
  // past the newest 1000 without an error. `id` breaks created_at ties so the
  // pages neither overlap nor skip.
  const ownerId = ownerFilterOf(req.authUser);
  const page = await readAllPages<ListCandidateRow>((from, to) => {
    let q = supabase
      .from('candidates')
      .select(LIST_CANDIDATE_COLUMNS)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true });
    if (req.query.role_id) q = q.eq('role_id', req.query.role_id as string);
    if (ownerId !== null) q = q.eq('owner_id', ownerId);
    return q.range(from, to);
  }, CANDIDATE_MAX_PAGES);
  if (!page.ok) return next(page.error);
  // Pages are separate requests, so a candidate created between two of them
  // shifts the newest-first order by one and repeats a row. Keep the first copy.
  const rows = uniqueById(page.rows);

  // The role this list is being rendered for. `phone_e164` is withheld from a
  // viewer: see `redactCandidatePhone`. This endpoint has always SELECTED the column;
  // what changed is that it can now hold a real number, which makes an
  // untouched `requireRole('viewer')` route a disclosure the diff would never
  // show. The boolean `phone_valid` is deliberately left visible to everyone.
  const role = req.authUser?.appRole;

  const result = await enrichCandidateListRows(rows, role);
  if (!result.ok) return res.status(503).json({ error: 'service_unavailable' });
  const enriched = result.rows;

  res.json(enriched);
  // M045 S9 shadow mode: with CANDIDATE_LIST_MODE=shadow, a sample of these answers is compared with
  // the stored read model AFTER the answer has gone out (counts only are logged). With the switch at
  // its default this returns at once and reads nothing.
  scheduleCandidateFactsShadow(enriched, role);
});

// Aggregate pipeline assessment metrics — viewer and above, over every
// candidate the list shows the caller. Truthful and efficient (paged and batched reads, no N+1):
//   - average_score: mean of each candidate's latest assessment score across
//     the assessed, non-suppressed cohort; null when none.
//   - recommendation_distribution: deterministic per-recommendation counts.
// Decision-use-blocked candidates are excluded (their automated
// recommendations are suppressed everywhere). Every candidate is counted,
// past PostgREST's row cap; a failed assessments read is a 503, never zeros.
candidatesRouter.get('/summary', requireRole('viewer'), async (req, res, next) => {
  const ownerId = ownerFilterOf(req.authUser);
  const page = await readAllPages<{ id: string; decision_use_blocked_at: string | null }>((from, to) => {
    let cq = supabase.from('candidates').select('id, decision_use_blocked_at').order('id', { ascending: true });
    if (ownerId !== null) cq = cq.eq('owner_id', ownerId);
    return cq.range(from, to);
  }, CANDIDATE_MAX_PAGES);
  if (!page.ok) return next(page.error);

  const eligibleIds = uniqueById(page.rows)
    .filter((c) => c.decision_use_blocked_at == null)
    .map((c) => c.id);

  const distribution: Record<Recommendation, number> = { advance: 0, hold: 0, reject: 0 };
  let scoreSum = 0;
  let scoreCount = 0;

  if (eligibleIds.length > 0) {
    const assessments = await loadAssessmentRows(eligibleIds);
    if (assessments === null) return res.status(503).json({ error: 'service_unavailable' });
    const phoneOnly = await withoutR1Assessments(assessments);
    if (phoneOnly === null) return res.status(503).json({ error: 'service_unavailable' });
    const latest = latestAssessmentByCandidate(phoneOnly.rows);
    for (const { overall_score, recommendation } of latest.values()) {
      if (recommendation) distribution[recommendation] += 1;
      if (overall_score != null) {
        scoreSum += overall_score;
        scoreCount += 1;
      }
    }
  }

  res.json({
    assessed_count: scoreCount,
    average_score: scoreCount > 0 ? Math.round((scoreSum / scoreCount) * 10) / 10 : null,
    recommendation_distribution: distribution,
  });
});

// Who Christy scored on given IST days (M047, R68 follow-up): viewer and above, the candidates the list
// shows the caller, the list's phone redaction and decision-use suppression. The rule, the one selected
// set behind both the counts and the rows, and the reads are in lib/candidate-scored.ts. No free-text
// key, so a GET is right. No audit row, like the list. Any failed read is a 503, never zeros. Declared
// before `/:id`, whose uuid check would otherwise answer it 400.
candidatesRouter.get('/scored', requireRole('viewer'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const query = parseScoredQuery(req.query as Record<string, unknown>);
    if (!query) {
      res.status(400).json({ error: { type: 'validation_error', message: 'from and to are IST days (YYYY-MM-DD, at most 31 days); role_id and job_id UUIDs; recommendation advance, hold, reject or none; limit 1 to 100' } });
      return;
    }
    const role = req.authUser?.appRole;
    const answer = await readScoredCandidates(createScoredReads(), query, candidateScope(req.authUser), (row) => redactCandidatePhone(row, role));
    if (!answer) {
      res.status(503).json({ error: 'service_unavailable' });
      return;
    }
    res.json(answer);
  } catch (e) {
    next(e);
  }
});

/** One Ashby job the Candidates page can filter by (`GET /api/candidates/ashby-jobs`). */
export interface CandidateAshbyJob {
  /** `ashby_job_mappings.id`: the value a list row's `ashby_job_id` carries. */
  id: string;
  /** The mapping's saved job name (`label`), trimmed; null when it has none. */
  name: string | null;
  status: AshbyJobStatus;
  /** The HIKU role the job screens for; null for a role-less (AI Interview) mapping. */
  role_id: string | null;
  /**
   * Rubric filter (0183): the metrics this job's agent (role) rates, the active scorecard's first in
   * display order, then retired ones (only older versions have them). Empty for a role-less job.
   * Present on every job or, when the read failed, on none.
   */
  rubric_metrics?: RubricMetric[];
}

/**
 * Page ceiling of the jobs read: 5 x 1,000 mappings. Mappings grow with
 * configuration, not candidates (production holds a handful), so past this the
 * route fails closed with an error rather than answering a silently short list.
 */
const ASHBY_JOBS_MAX_PAGES = 5;

/** A mapping row as the jobs read selects it, projected to the four public fields. */
function projectAshbyJob(row: Record<string, unknown>): CandidateAshbyJob | null {
  if (typeof row.id !== 'string') return null;
  // A status the code does not know is dropped, as the list's ashby_job_status
  // drops it: no row can be attributed to such a job, so it filters nothing.
  if (row.status !== 'enabled' && row.status !== 'paused' && row.status !== 'drift') return null;
  const label = typeof row.label === 'string' ? row.label.trim() : '';
  return {
    id: row.id,
    name: label === '' ? null : label,
    status: row.status,
    role_id: typeof row.role_id === 'string' ? row.role_id : null,
  };
}

// The Ashby jobs the Candidates page filters by — viewer and above. Every
// NON-ARCHIVED `ashby_job_mappings` row, any mapping_kind (an AI Interview
// mapping has no role and is still a job candidates flow through), live and
// paused alike: the filter must reach every candidate the list can show.
//
// Exactly four fields leave: the mapping id (what each list row's
// `ashby_job_id` carries), the saved job name, the status and the role. Never
// the Ashby external job id, stage ids or the owner. The live Ashby directory
// (Mission Control `/jobs`) is admin-only, audited and calls Ashby; this reads
// only our own saved names.
//
// Interviewer sees only mappings they own (the owner rule of the candidate
// list and GET /api/roles); admin and viewer see all. No audit row: the same
// kind of unaudited viewer read as GET /api/roles. A database error is an
// error response, never an empty list (the page then keeps its role filter).
// Paged past PostgREST's row cap, bounded at ASHBY_JOBS_MAX_PAGES pages; past
// the bound it is an error, never a short list.
//
// Declared before `/:id`, whose uuid param check would otherwise answer it 400.
candidatesRouter.get('/ashby-jobs', requireRole('viewer'), async (req, res, next) => {
  const ownerId = ownerFilterOf(req.authUser);
  const page = await readAllPages<Record<string, unknown>>((from, to) => {
    let q = supabase
      .from('ashby_job_mappings')
      .select('id, label, status, role_id')
      .is('archived_at', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });
    if (ownerId !== null) q = q.eq('owner_id', ownerId);
    return q.range(from, to);
  }, ASHBY_JOBS_MAX_PAGES);
  if (!page.ok) return next(page.error);
  // Pages are separate requests: a mapping created between two of them can
  // repeat a row. Keep the first copy.
  const seen = new Set<string>();
  const jobs: CandidateAshbyJob[] = [];
  for (const row of page.rows) {
    const job = projectAshbyJob(row);
    if (!job || seen.has(job.id)) continue;
    seen.add(job.id);
    jobs.push(job);
  }
  // Rubric filter (0183): metric keys, names and weights only (never instructions or rubric text),
  // the same metric facts every scorecard on the candidate page already shows to viewer and above.
  // A failed read leaves the field off every job; the page then shows no rubric filter.
  const roleIds = [...new Set(jobs.map((job) => job.role_id).filter((id): id is string => id !== null))];
  const metrics = await loadRoleRubricMetrics(supabase as unknown as RubricRpcClient, roleIds);
  res.json({
    jobs: metrics === null
      ? jobs
      : jobs.map((job) => ({ ...job, rubric_metrics: job.role_id ? metrics.get(job.role_id) ?? [] : [] })),
  });
});

// M045 S10: the server-side list (`/page`, `/facets`, `/review-next`, `/pick`), 404 unless
// CANDIDATE_LIST_MODE=server. Registered here, before `/:id`, whose uuid check would otherwise answer
// them 400 (routes/candidate-list.ts).
registerCandidateListRoutes(candidatesRouter);

// Manual phone request — interviewer/admin. This route only creates/adopts the
// application-scoped engagement. The due pass and `admit_phone_attempt` remain
// the only path that can originate a call, so an HTTP retry cannot dial twice.
candidatesRouter.post(
  '/:id/phone-call',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  validateBody(manualPhoneCallBodySchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }

    try {
      let query = supabase
        .from('candidates')
        .select('id, owner_id')
        .eq('id', req.params.id);
      const ownerId = ownerFilterOf(req.authUser);
      if (ownerId !== null) query = query.eq('owner_id', ownerId);
      const { data: candidate, error: candidateError } = await query.maybeSingle();
      if (candidateError || !candidate) {
        res.status(404).json({ ok: false, error: 'candidate_not_found' });
        return;
      }

      const { data, error } = await supabase.rpc('request_candidate_phone_call', {
        p_candidate_id: req.params.id,
        p_now: new Date().toISOString(),
      });
      // 0144 §3 (S12 fix round F4): an application the public R1 booking page
      // imported is never phone-screened; the engagement guard refused the
      // insert and the RPC wrote nothing. A plain refusal, not an outage.
      if (error && isR1PublicBookingEngagementRefusal(error)) {
        await recordAudit(req, 'resource.create', 409, {
          metadata: { resource: 'phone_call_request', status: NOT_PHONE_SCREENED },
        });
        res.status(409).json({ ok: false, error: NOT_PHONE_SCREENED });
        return;
      }
      if (error) {
        candidateLogger.warn('unknown_event', {
          error_category: 'manual_phone_request',
          error_type: 'rpc_failed',
        });
        res.status(503).json({ ok: false, error: 'phone_request_unavailable' });
        return;
      }

      const status = data && typeof data === 'object' && 'status' in data
        ? String((data as { status: unknown }).status)
        : 'unknown';
      const accepted = status === 'eligible' || status === 'scheduled_next_window'
        || status === 'already_requested';
      await recordAudit(req, 'resource.create', accepted ? 202 : 409, {
        metadata: { resource: 'phone_call_request', status },
      });
      // 0114 (C8): the same person already has a live or completed screen for
      // this role on another candidate row, so ensure HELD this engagement in
      // pending_prereqs. A distinct error code (not phone_request_refused) so
      // the client can offer the release action; the other row is never named.
      if (status === PHONE_DUPLICATE_APPLICATION_STATUS) {
        res.status(409).json({ ok: false, error: PHONE_DUPLICATE_APPLICATION_STATUS, status });
        return;
      }
      if (!accepted) {
        res.status(409).json({ ok: false, error: 'phone_request_refused', status });
        return;
      }
      res.status(202).json({ ok: true, status: status === 'already_requested' ? 'already_requested' : 'requested' });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_request_unavailable' });
    }
  },
);

/**
 * Candidate-scoped phone attempt history. This is a separate read boundary
 * from the legacy candidate detail payload: explicit columns prevent lease,
 * provider, phone and storage metadata from crossing into the UI.
 */
candidatesRouter.get(
  '/:id/phone-attempts',
  requireRole('viewer'),
  validateParams(candidateIdParamSchema),
  validateQuery(candidatePhoneAttemptsQuerySchema),
  async (req, res) => {
    const user = req.authUser;
    const candidateId = req.params.id;
    if (!user || !(await candidateVisibleToRecruiter(candidateId, user))) {
      return res.status(404).json({ error: 'Candidate not found' });
    }
    const query = req.query as unknown as { limit: number; before?: string; session_id?: string };
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), PHONE_ATTEMPT_HISTORY_MAX);
    const cursor = decodeAttemptHistoryCursor(query.before);
    if (query.before && !cursor) {
      return res.status(400).json({ error: 'Invalid attempt history cursor' });
    }
    // M013 S02 (T07): the legs of ONE session, oldest first ("Call 1 of 2").
    // Validated as a uuid by the query schema; re-checked here because it is
    // interpolated into a PostgREST filter. The candidate scope below still
    // applies, so another candidate's session lists nothing.
    const sessionFilter = typeof query.session_id === 'string' && uuidSchema.safeParse(query.session_id).success
      ? query.session_id
      : null;
    if (query.session_id !== undefined && !sessionFilter) {
      return res.status(400).json({ error: 'Invalid session filter' });
    }
    const ascending = sessionFilter !== null;

    try {
      // Fetch engagement ids in stable pages. A candidate can have more than
      // the PostgREST default page size after rescreen cycles; truncating at
      // 500 silently dropped older attempt legs from the history.
      const engagementIds: string[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data: engagements, error: engagementError } = await supabase
          .from('phone_engagements')
          .select('id')
          .eq('candidate_id', candidateId)
          .order('id', { ascending: true })
          .range(offset, offset + 499);
        if (engagementError) return res.status(503).json({ error: 'Phone attempt history unavailable' });
        const page = (engagements ?? [])
          .map((row) => (row as { id?: unknown }).id)
          .filter((id): id is string => typeof id === 'string');
        engagementIds.push(...page);
        if (page.length < 500) break;
      }
      if (engagementIds.length === 0) return res.json({ attempts: [], next_cursor: null });

      let attemptQuery = supabase
        .from('phone_call_attempts')
        .select(`id,attempt_seq,admitted_at,answered_at,ended_at,state,abandon_reason,outcome_class,session_id,recording_session_id,recording_object_key,recording_sha256,recording_size_bytes,recording_content_type,recording_ready,recording_quarantined,recording_deleted_at,egress_status,${ATTEMPT_LEG_TIMING_COLUMNS}`)
        .in('engagement_id', engagementIds)
        .order('admitted_at', { ascending })
        .order('id', { ascending })
        .limit(limit + 1);
      // ONE `or` filter: the keyset cursor (direction follows the order) and
      // the session filter are combined into a single logic tree rather than
      // two `or` parameters.
      const op = ascending ? 'gt' : 'lt';
      const cursorFilter = cursor
        ? `admitted_at.${op}.${cursor.admitted_at},and(admitted_at.eq.${cursor.admitted_at},id.${op}.${cursor.id})`
        : null;
      const sessionFilterTree = sessionFilter
        ? `session_id.eq.${sessionFilter},recording_session_id.eq.${sessionFilter}`
        : null;
      if (cursorFilter && sessionFilterTree) {
        attemptQuery = attemptQuery.or(`and(or(${sessionFilterTree}),or(${cursorFilter}))`);
      } else if (cursorFilter ?? sessionFilterTree) {
        attemptQuery = attemptQuery.or((cursorFilter ?? sessionFilterTree) as string);
      }
      const { data: rows, error: attemptError } = await attemptQuery;
      if (attemptError) return res.status(503).json({ error: 'Phone attempt history unavailable' });
      const allRows = (rows ?? []) as Array<AttemptLegTimingRow & {
        id: string;
        attempt_seq: number;
        admitted_at: string;
        answered_at: string | null;
        ended_at: string | null;
        state: string;
        abandon_reason?: string | null;
        outcome_class: string | null;
        session_id: string | null;
        recording_session_id: string | null;
        recording_object_key: string | null;
        recording_sha256: string | null;
        recording_size_bytes: number | null;
        recording_content_type: string | null;
        recording_ready: boolean;
        recording_quarantined: boolean;
        recording_deleted_at: string | null;
        egress_status: string | null;
      }>;
      const hasNext = allRows.length > limit;
      const shown = hasNext ? allRows.slice(0, limit) : allRows;

      // D8: what each leg's own ledger facts say (opt-out / in-call deferral
      // / booked callback on a CONSENTED leg; a reconciler-detected end on
      // any leg). ONE batched read for the page, keyed by attempt id — never
      // one query per row, never the engagement's state. The download audit
      // loads the same facts through the same helper.
      const legConsentFacts = await loadLegConsentFacts(shown.map((row) => row.id));
      if (!legConsentFacts) return res.status(503).json({ error: 'Phone attempt history unavailable' });
      const sessionIds = [...new Set(shown.map((row) => row.session_id ?? row.recording_session_id).filter((id): id is string => !!id))];
      const sessionLifecycle = new Map<string, {
        ownerId: string | null;
        status: string | null;
        endedAt: string | null;
        revokedAt: string | null;
        quarantined: boolean;
        deletedAt: string | null;
      }>();
      if (sessionIds.length > 0) {
        const { data: sessionRows, error: sessionError } = await supabase
          .from('call_sessions')
          .select('id,owner_id,status,ended_at,recording_revoked_at,recording_quarantined,recording_deleted_at')
          .in('id', sessionIds)
          .limit(sessionIds.length);
        if (sessionError) return res.status(503).json({ error: 'Phone attempt history unavailable' });
        for (const session of sessionRows ?? []) {
          const row = session as {
            id?: unknown;
            owner_id?: unknown;
            status?: unknown;
            ended_at?: unknown;
            recording_revoked_at?: unknown;
            recording_quarantined?: unknown;
            recording_deleted_at?: unknown;
          };
          if (typeof row.id === 'string') {
            sessionLifecycle.set(row.id, {
              ownerId: typeof row.owner_id === 'string' ? row.owner_id : null,
              status: typeof row.status === 'string' ? row.status : null,
              endedAt: typeof row.ended_at === 'string' ? row.ended_at : null,
              revokedAt: typeof row.recording_revoked_at === 'string' ? row.recording_revoked_at : null,
              quarantined: row.recording_quarantined === true,
              deletedAt: typeof row.recording_deleted_at === 'string' ? row.recording_deleted_at : null,
            });
          }
        }
      }

      // The transcript route (routes/screening.ts) opens to an admin and an
      // interviewer. Only they receive a link the route can actually open; a
      // viewer still gets the complete attempt history without a false link.
      const transcriptKind = new Map<string, 'none' | 'gate_only' | 'session'>();
      if (hasFullAccess(user.appRole) && sessionIds.length > 0) {
        const sawTurn = new Set<string>();
        const sawInterviewTurn = new Set<string>();
        // The classification only needs one row of each kind. Per-session
        // bounded probes avoid a 1,000-row cap misclassifying a long session
        // when its interview turns occur after its gate turns.
        const transcriptProbes = await Promise.all(sessionIds.map(async (sessionId) => {
          const [anyTurns, interviewTurns] = await Promise.all([
            supabase.from('transcript_turns').select('session_id').eq('session_id', sessionId).limit(1),
            supabase.from('transcript_turns').select('session_id').eq('session_id', sessionId).eq('is_gate', false).limit(1),
          ]);
          return { sessionId, anyTurns, interviewTurns };
        }));
        for (const probe of transcriptProbes) {
          if (probe.anyTurns.error || probe.interviewTurns.error) {
            return res.status(503).json({ error: 'Phone attempt history unavailable' });
          }
          if ((probe.anyTurns.data ?? []).length > 0) sawTurn.add(probe.sessionId);
          if ((probe.interviewTurns.data ?? []).length > 0) sawInterviewTurn.add(probe.sessionId);
        }
        for (const sessionId of sessionIds) {
          transcriptKind.set(
            sessionId,
            !sawTurn.has(sessionId) ? 'none' : sawInterviewTurn.has(sessionId) ? 'session' : 'gate_only',
          );
        }
      }

      return res.json({
        attempts: shown.map((row) => {
          const evidenceSessionId = row.session_id ?? row.recording_session_id;
          const kind = evidenceSessionId ? (transcriptKind.get(evidenceSessionId) ?? 'none') : 'none';
          const parent = evidenceSessionId ? sessionLifecycle.get(evidenceSessionId) : undefined;
          const canReadSession = !isOwnerLimited(user.appRole)
            || (parent !== undefined && parent.ownerId === user.id);
          const parentLifecycleBlocked = parent === undefined
            || Boolean(parent.revokedAt || parent.deletedAt || parent.quarantined);
          const recordingState = !canReadSession || parentLifecycleBlocked || row.recording_quarantined || row.recording_deleted_at || row.egress_status === 'failed'
            ? 'unavailable'
            : row.recording_ready && row.recording_object_key && row.recording_sha256
                && row.recording_size_bytes && row.recording_content_type
              ? 'ready'
              : row.recording_object_key
                ? 'processing'
                : 'unavailable';
          // M013 S02 (T07): the leg's connected window and recording facts.
          // The recording facts follow the `recording.reason` rule: a caller
          // who may not read the session learns nothing about its audio.
          // A reconciler-detected end is the sweep's detection time (`detected`),
          // not an exact end. A leg whose audio cannot be played (erased,
          // revoked, quarantined, failed, or not yet uploaded) states no
          // recorded length or tail note, as the Overview list does.
          // A completed session's end bounds the leg (0125 §3a): its end is
          // capped there, and a leg the reclaim ended only after it counts up
          // to it when the worker completed the session.
          const timing: AttemptLegTiming = attemptLegTiming({
            ...row,
            end_detected_by_sweep: legConsentFacts.get(row.id)?.endDetectedBySweep === true,
            session_ended_at: parent?.status === 'completed' ? parent.endedAt : null,
          });
          const recordingFacts = canReadSession && recordingState !== 'unavailable'
            ? {
                recorded_sec: timing.recorded_sec,
                recorded_sec_estimated: timing.recorded_sec_estimated,
                recording_started_at_ms: timing.recording_started_at_ms,
                tail_may_be_missing: timing.tail_may_be_missing,
              }
            : {
                recorded_sec: null,
                recorded_sec_estimated: false,
                recording_started_at_ms: null,
                tail_may_be_missing: false,
              };
          return {
            id: row.id,
            attempt_seq: row.attempt_seq,
            admitted_at: row.admitted_at,
            answered_at: row.answered_at,
            ended_at: row.ended_at,
            state: row.state,
            // Why an `abandoned` attempt was abandoned (0083). Only
            // 'infra_deferred' (never placed: no carrier contacted) is a
            // member of the CHECK; NULL on an abandoned row means the lease
            // was reclaimed mid-call. Projected through that one-value
            // allowlist so nothing else can ever be echoed.
            abandon_reason: row.abandon_reason === 'infra_deferred' ? 'infra_deferred' : null,
            outcome_class: row.outcome_class,
            // Kept for existing clients, and now the SAME figure as
            // `connected_sec`: the observed end is preferred, and a leg ended
            // only by the lease reclaim has no length (null), never the
            // minutes between the hang-up and the sweep.
            duration_sec: timing.connected_sec,
            connected_from: timing.connected_from,
            connected_to: timing.connected_to,
            connected_to_source: timing.connected_to_source,
            connected_sec: timing.connected_sec,
            ...recordingFacts,
            // The session this leg belongs to: the consent binding, else the
            // evidence-only binding (0107). Reconnect legs share it.
            session_ref: evidenceSessionId ?? null,
            recording: {
              state: recordingState,
              // access_unavailable first: a caller who may not read the
              // session learns nothing about its recording's lifecycle.
              reason: !canReadSession
                ? 'access_unavailable'
                : row.recording_deleted_at || parent?.deletedAt
                  ? 'deleted'
                  // Consent to the recording was withdrawn on the parent: the
                  // audio may still exist, but it is not "no recording".
                  : parent?.revokedAt
                    ? 'revoked'
                  : row.recording_quarantined || parent?.quarantined
                    ? 'quarantined'
                    : row.egress_status === 'failed'
                      ? 'recording_failed'
                      : recordingState === 'unavailable' ? 'no_recording' : undefined,
            },
            // Same rule as `recording.reason`: a caller who may not read the
            // session learns nothing about how its audio was captured.
            consent_stage: canReadSession
              ? attemptConsentStage(
                  row,
                  evidenceSessionId ? (parent ? parent.status : undefined) : undefined,
                  row.session_id ? (legConsentFacts.get(row.id) ?? NO_LEG_CONSENT_FACTS) : null,
                )
              : null,
            transcript: hasFullAccess(user.appRole) && evidenceSessionId && kind !== 'none'
              ? {
                  href: `/sessions/${evidenceSessionId}`,
                  scope: 'session',
                  kind: kind === 'gate_only' ? 'gate_only' : 'session',
                  // This link is to the reusable SESSION transcript, never an
                  // exact attempt transcript. The warning stays true even if
                  // pagination happens to show only one leg for this session.
                  shared_session: true,
                }
              : null,
          };
        }),
        next_cursor: hasNext
          ? encodeAttemptHistoryCursor({ admitted_at: shown[shown.length - 1].admitted_at, id: shown[shown.length - 1].id })
          : null,
      });
    } catch {
      return res.status(503).json({ error: 'Phone attempt history unavailable' });
    }
  },
);

// Candidate-profile appointment booking resolves the active cycle and slot in
// one SQL transaction. There is no raw engagement-id input and no provider
// operation; the normal due loop remains the only dial path.
candidatesRouter.post(
  '/:id/phone-appointments',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  validateBody(phoneCandidateAppointmentCreateSchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    if (!(await candidateVisibleToRecruiter(req.params.id, req.authUser))) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }
    const body = req.body as { starts_at: string; ends_at: string };
    try {
      const { data, error } = await supabase.rpc('schedule_candidate_phone_appointment', {
        p_candidate_id: req.params.id,
        p_starts_at: body.starts_at,
        p_ends_at: body.ends_at,
        p_actor_id: req.authUser?.id ?? null,
        p_now: new Date().toISOString(),
      });
      // 0144 §3 (S12 fix round F4): a public booking import is never
      // phone-screened, so no slot can be booked for it; nothing was written.
      if (error && isR1PublicBookingEngagementRefusal(error)) {
        res.status(409).json({ ok: false, error: NOT_PHONE_SCREENED });
        return;
      }
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
        return;
      }
      const status = rpcStatus(data);
      if (status === 'ok' || status === 'ok_prereqs_pending') {
        await recordAudit(req, 'resource.create', 201, {
          metadata: { resource: 'phone_appointment', outcome: status },
        });
        const row = data as Record<string, unknown>;
        res.status(201).json({
          ok: true,
          appointment_id: typeof row.appointment_id === 'string' ? row.appointment_id : null,
          version: typeof row.version === 'number' ? row.version : null,
          engagement_state: typeof row.engagement_state === 'string' ? row.engagement_state : null,
          prereqs_pending: status === 'ok_prereqs_pending',
          superseded_appointment_id: null,
        });
        return;
      }
      // 0114 (C8): schedule_candidate_phone_appointment books nothing for a
      // same-job duplicate application held in pending_prereqs. Named
      // explicitly (it would also fall through below) because the web client
      // keys its release action on this exact code.
      if (status === PHONE_DUPLICATE_APPLICATION_STATUS) {
        res.status(409).json({ ok: false, error: PHONE_DUPLICATE_APPLICATION_STATUS });
        return;
      }
      res.status(409).json({ ok: false, error: status === 'unknown_status' ? 'phone_rpc_unknown_status' : status });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
    }
  },
);

// 0114 (C8-C). Release a same-job duplicate-application hold. The same authz
// as the manual phone request (admin and interviewer, any candidate),
// because releasing the hold is what lets that request's engagement proceed.
// The engagement is resolved SERVER-SIDE from the candidate: the browser never
// names one. A candidate row is one application, so normally exactly one held
// engagement exists; more than one is refused rather than guessed. The SQL
// re-checks the hold under the link and engagement locks, records the
// release, writes its own `phone_identity_hold_release` audit row, and re-runs
// the prerequisite evaluator. It never creates an attempt or a queue job — the
// due pass and admit_phone_attempt remain the only dial path.
candidatesRouter.post(
  '/:id/phone/release-duplicate-hold',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  validateBody(manualPhoneCallBodySchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    const actorId = req.authUser?.id;
    if (!actorId) {
      res.status(403).json({ ok: false, error: 'actor_required' });
      return;
    }
    if (!(await candidateVisibleToRecruiter(req.params.id, req.authUser))) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }
    try {
      const { data: rows, error: readError } = await supabase
        .from('phone_engagements')
        .select('id')
        .eq('candidate_id', req.params.id)
        .eq('state', 'pending_prereqs')
        .eq('state_reason', PHONE_DUPLICATE_APPLICATION_STATUS)
        .is('terminal_at', null)
        .limit(2);
      if (readError) {
        res.status(503).json({ ok: false, error: 'phone_release_unavailable' });
        return;
      }
      const held = (Array.isArray(rows) ? rows : [])
        .map((row) => (row as { id?: unknown }).id)
        .filter((id): id is string => typeof id === 'string');
      if (held.length === 0) {
        res.status(409).json({ ok: false, error: 'phone_hold_not_held' });
        return;
      }
      if (held.length > 1) {
        res.status(409).json({ ok: false, error: 'phone_hold_ambiguous' });
        return;
      }

      const { data, error } = await supabase.rpc('release_phone_identity_hold', {
        p_engagement_id: held[0],
        p_actor_id: actorId,
        p_now: new Date().toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_release_unavailable' });
        return;
      }
      const raw = rpcStatus(data);
      const status = RELEASE_PHONE_IDENTITY_HOLD_STATUSES.includes(raw)
        ? raw : 'unknown_status';
      await recordAudit(req, 'resource.update', status === 'ok' ? 200 : 409, {
        metadata: { resource: 'phone_identity_hold', outcome: status },
      });
      if (status === 'ok') {
        res.json({
          ok: true,
          status: 'released',
          engagement_id: held[0],
          // What the prerequisite evaluator said once the hold was lifted
          // (eligible, scheduled_next_window, or a stable pending reason).
          prerequisite_status: prerequisiteStatus(data),
        });
        return;
      }
      if (status === 'not_held') {
        // Lost a race: another operator released it, or it moved on.
        res.status(409).json({ ok: false, error: 'phone_hold_not_held' });
        return;
      }
      if (status === 'not_found') {
        res.status(404).json({ ok: false, error: 'phone_hold_not_found' });
        return;
      }
      if (status === 'actor_required') {
        res.status(403).json({ ok: false, error: 'actor_required' });
        return;
      }
      res.status(500).json({ ok: false, error: 'phone_rpc_unknown_status' });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_release_unavailable' });
    }
  },
);

// Reschedule/cancel from a candidate profile. The appointment id is checked
// against the candidate before the mutation, and the SQL RPC re-checks its
// version under the engagement lock.
candidatesRouter.patch(
  '/:id/phone-appointments/:appointmentId',
  requireRole('interviewer'),
  validateParams(idParamSchema.extend({ appointmentId: uuidSchema })),
  validateBody(phoneCandidateAppointmentPatchSchema.omit({ appointment_id: true })),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    if (!(await candidateVisibleToRecruiter(req.params.id, req.authUser))) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }
    try {
      const { data: appointment, error: appointmentError } = await supabase
        .from('phone_appointments')
        .select('id,engagement_id,status,version')
        .eq('id', req.params.appointmentId)
        .maybeSingle();
      if (appointmentError || !appointment) {
        res.status(404).json({ ok: false, error: 'appointment_not_found' });
        return;
      }
      const { data: engagement, error: engagementError } = await supabase
        .from('phone_engagements')
        .select('candidate_id')
        .eq('id', appointment.engagement_id)
        .maybeSingle();
      if (engagementError || !engagement || engagement.candidate_id !== req.params.id) {
        res.status(404).json({ ok: false, error: 'appointment_not_found' });
        return;
      }
      const body = req.body as { starts_at: string; ends_at: string; version: number };
      const { data, error } = await supabase.rpc('schedule_phone_appointment', {
        p_engagement_id: appointment.engagement_id,
        p_starts_at: body.starts_at,
        p_ends_at: body.ends_at,
        p_source: 'hr_manual',
        p_actor_id: req.authUser?.id ?? null,
        p_expected_version: body.version,
        p_now: new Date().toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
        return;
      }
      const status = rpcStatus(data);
      const row = data as Record<string, unknown>;
      if ((status === 'ok' || status === 'ok_prereqs_pending') && 'superseded_appointment_id' in row) {
        if (row.superseded_appointment_id === null) {
          // A concurrent cancel won between the read and the RPC. Undo the
          // create that schedule_phone_appointment necessarily performed when
          // it found no live row, then report the lost update.
          if (typeof row.appointment_id === 'string' && typeof row.version === 'number') {
            // Not undone means a call stays booked that nobody asked for: the answer is the same, the log says so.
            await tryWrite('phone_appointment_undo_failed', supabase.rpc('cancel_phone_appointment', {
              p_appointment_id: row.appointment_id,
              p_reason: 'hr_cancelled',
              p_actor_id: req.authUser?.id ?? null,
              p_expected_version: row.version,
              p_now: new Date().toISOString(),
            }));
          }
          res.status(409).json({ ok: false, error: 'version_conflict' });
          return;
        }
        await recordAudit(req, 'resource.update', 200, {
          metadata: { resource: 'phone_appointment', outcome: status },
        });
        res.json({
          ok: true,
          appointment_id: typeof row.appointment_id === 'string' ? row.appointment_id : null,
          version: typeof row.version === 'number' ? row.version : null,
          engagement_state: typeof row.engagement_state === 'string' ? row.engagement_state : null,
          prereqs_pending: status === 'ok_prereqs_pending',
          superseded_appointment_id: typeof row.superseded_appointment_id === 'string'
            ? row.superseded_appointment_id : null,
        });
        return;
      }
      res.status(409).json({ ok: false, error: status === 'unknown_status' ? 'phone_rpc_unknown_status' : status });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
    }
  },
);

candidatesRouter.delete(
  '/:id/phone-appointments/:appointmentId',
  requireRole('interviewer'),
  validateParams(idParamSchema.extend({ appointmentId: uuidSchema })),
  validateBody(phoneAppointmentCancelSchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    if (!(await candidateVisibleToRecruiter(req.params.id, req.authUser))) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }
    try {
      const { data: appointment, error: appointmentError } = await supabase
        .from('phone_appointments')
        .select('id,engagement_id,status')
        .eq('id', req.params.appointmentId)
        .maybeSingle();
      if (appointmentError || !appointment) {
        res.status(404).json({ ok: false, error: 'appointment_not_found' });
        return;
      }
      const { data: engagement, error: engagementError } = await supabase
        .from('phone_engagements')
        .select('candidate_id')
        .eq('id', appointment.engagement_id)
        .maybeSingle();
      if (engagementError || !engagement || engagement.candidate_id !== req.params.id) {
        res.status(404).json({ ok: false, error: 'appointment_not_found' });
        return;
      }
      const body = req.body as { reason: string; version: number };
      const { data, error } = await supabase.rpc('cancel_phone_appointment', {
        p_appointment_id: req.params.appointmentId,
        p_reason: body.reason,
        p_actor_id: req.authUser?.id ?? null,
        p_expected_version: body.version,
        p_now: new Date().toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
        return;
      }
      const status = rpcStatus(data);
      if (status === 'ok' || status === 'already_cancelled') {
        await recordAudit(req, 'resource.delete', 200, {
          metadata: { resource: 'phone_appointment', outcome: status },
        });
        const row = data as Record<string, unknown>;
        res.json({
          ok: true,
          appointment_id: typeof row.appointment_id === 'string' ? row.appointment_id : req.params.appointmentId,
          version: typeof row.version === 'number' ? row.version : null,
          already_cancelled: status === 'already_cancelled',
        });
        return;
      }
      res.status(409).json({ ok: false, error: status === 'unknown_status' ? 'phone_rpc_unknown_status' : status });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_schedule_unavailable' });
    }
  },
);

// M047: Hiku's own review of the candidate's phone screening call, for the candidate page. Admins and
// interviewers, like the call's transcript. It changes nothing in the scorecard or in Ashby. 404 (a route that does not exist)
// while Ask Hiku (HIKU_ENABLED) or its reviews (HIKU_REVIEWS_ENABLED) are off, and the same 404 as an unknown
// candidate outside the caller's scope. A restriction or erasure request, or no review: `none`; under an
// appeal, with a review stored: `withheld`. All reading of the review is in lib/hiku/review/page.ts.
candidatesRouter.get(
  '/:id/hiku-review',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { config } = readHikuConfig(process.env);
    if (!config.enabled || !config.capabilities.reviews) return res.status(404).json({ error: 'Not found' });
    try {
      const user = req.authUser;
      if (!user || !(await candidateVisibleToRecruiter(req.params.id, user))) {
        return res.status(404).json({ error: 'Candidate not found' });
      }
      const client = supabase as unknown as SupabaseClient;
      const view = await reviewPageView(req.params.id, {
        loader: createSupabaseReviewLoader(client),
        db: createSupabaseReviewDb(client),
        showVerdict: config.reviews.showVerdict,
        promptSha: currentReviewerPromptSha(),
        now: Date.now(),
      });
      return res.json(view);
    } catch {
      // A code only: never the error text, never a candidate's data.
      candidateLogger.warn('unknown_event', { error_category: 'hiku_review_page', error_type: 'read_failed' });
      return res.status(503).json({ error: 'hiku_review_read_error' });
    }
  },
);

// Phone-cycle history is deliberately a separate, bounded projection. It is
// addressed by candidate rather than a generic phone-calendar read, so the
// candidate is resolved in the caller's scope before any service-role phone query.
// M050 (ruling W15): the read-only WhatsApp panel. Same staff access as the page's phone attempts.
// Our first messages and fixed replies are stored as codes and rendered here from texts.ts; the chat
// words and the candidate's words are shown as text. An empty list when nothing exists.
// M052: every lane (Christy's warm and cold, Lexy's), and `lexy`, the invite button's state for the
// candidate's newest open application (null until 0222 is applied: the 0216 read answers then, F9).
candidatesRouter.get(
  '/:id/whatsapp',
  requireRole('viewer'),
  validateParams(candidateIdParamSchema),
  async (req, res) => {
    const user = req.authUser;
    const candidateId = req.params.id;
    if (!user || !(await candidateVisibleToRecruiter(candidateId, user))) {
      return res.status(404).json({ error: 'Candidate not found' });
    }
    const booking = lexyBookingState();
    const whatsapp = createSupabaseWhatsappStaffStore(supabase as unknown as SupabaseClient);
    const view = await whatsapp.candidateView(candidateId, booking.publicOn);
    if (view === null) return res.status(503).json({ error: 'whatsapp_read_error' });
    const config = loadWhatsappConfig(process.env);
    // M066: which words each reply was sent with, read only while the env arm is on.
    const voices = config.naturalEnabled && whatsapp.naturalVoices !== undefined
      ? await whatsapp.naturalVoices((Array.isArray(view.threads) ? view.threads : []).flatMap((t) => messageIdsOf((t as { messages?: unknown } | null)?.messages)))
      : undefined;
    return res.json({
      threads: whatsappPanelThreads(view, config.handoffContact, { bookUrl: booking.bookUrl, ...(voices === undefined ? {} : { voices }) }),
      lexy: whatsappPanelLexy(view),
    });
  },
);

/** The states in which a call is still to come. */
const PLANNED_CALL_STATES = new Set(['pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry']);

/**
 * N81: they tapped "Not interested" on WhatsApp after this call was planned or booked (0261 whatsapp_said_no, read
 * only), so it does not go out, whoever booked it. One line on the page hangs on it: a failed read says nothing and
 * never fails the card.
 */
async function whatsappSaidNo(engagementId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc('whatsapp_said_no', { p_engagement_id: engagementId });
    return !error && data === true;
  } catch {
    return false;
  }
}

/**
 * N69: the open WhatsApp question that holds the planned call (0260 whatsapp_natural_hold, read only): 'no' for "Are
 * you not interested in this role?", 'stop' for the STOP question, null for none. One line on the page hangs on it,
 * so a failed read says nothing and never fails the card.
 */
async function whatsappHoldOf(engagementId: string): Promise<'no' | 'stop' | null> {
  try {
    const { data, error } = await supabase.rpc('whatsapp_natural_hold', {
      p_engagement_id: engagementId,
      p_now: new Date().toISOString(),
    });
    const ask = error || data === null || typeof data !== 'object' ? null : (data as { ask?: unknown }).ask;
    return ask === 'no' || ask === 'stop' ? ask : null;
  } catch {
    return null;
  }
}

candidatesRouter.get(
  '/:id/phone-cycles',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.json({ ok: true, enabled: false, cycles: [], current_cycle: null });
      return;
    }

    let candidateQuery = supabase
      .from('candidates')
      .select('id,owner_id')
      .eq('id', req.params.id);
    const ownerId = ownerFilterOf(req.authUser);
    if (ownerId !== null) candidateQuery = candidateQuery.eq('owner_id', ownerId);
    const { data: candidate, error: candidateError } = await candidateQuery.maybeSingle();
    if (candidateError || !candidate) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }

    try {
      const { data: rows, error } = await supabase
        .from('phone_engagements')
        .select('id,cycle_number,state,state_reason,version,no_answer_attempts,no_answer_limit,reconnects_used,provider_failures,next_eligible_at,last_attempt_at,terminal_at,created_at,updated_at,session_id')
        .eq('candidate_id', req.params.id)
        .order('cycle_number', { ascending: false })
        .limit(10);
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_read_error' });
        return;
      }

      const engagements = (rows ?? []) as Array<Record<string, unknown>>;
      const engagementIds = engagements
        .map((row) => typeof row.id === 'string' ? row.id : null)
        .filter((id): id is string => id !== null);
      const sessionIds = engagements
        .map((row) => typeof row.session_id === 'string' ? row.session_id : null)
        .filter((id): id is string => id !== null);

      const [appointmentsResult, assessmentsResult] = await Promise.all([
        engagementIds.length === 0
          ? Promise.resolve({ data: [], error: null })
          : supabase
            .from('phone_appointments')
            .select('id,engagement_id,starts_at,ends_at,status,source,version')
            .in('engagement_id', engagementIds)
            .in('status', ['scheduled', 'confirmed'])
            .order('starts_at', { ascending: true })
            .limit(10),
        sessionIds.length === 0
          ? Promise.resolve({ data: [], error: null })
          : supabase
            .from('assessments')
            .select('session_id')
            .in('session_id', sessionIds)
            .eq('source', 'phone')
            .limit(10),
      ]);
      if (appointmentsResult.error || assessmentsResult.error) {
        res.status(503).json({ ok: false, error: 'phone_read_error' });
        return;
      }

      const appointments = (appointmentsResult.data ?? []) as Array<Record<string, unknown>>;
      const appointmentByEngagement = new Map<string, Record<string, unknown>>();
      for (const appointment of appointments) {
        if (typeof appointment.engagement_id === 'string') {
          appointmentByEngagement.set(appointment.engagement_id, appointment);
        }
      }
      const scoredSessions = new Set(
        ((assessmentsResult.data ?? []) as Array<Record<string, unknown>>)
          .map((row) => typeof row.session_id === 'string' ? row.session_id : null)
          .filter((id): id is string => id !== null),
      );

      const planned = engagements.find((row) => typeof row.terminal_at !== 'string');
      const plannedId = planned && typeof planned.id === 'string' && PLANNED_CALL_STATES.has(String(planned.state))
        ? planned.id : null;
      const [saidNo, hold] = plannedId === null
        ? [false, null] as const
        : await Promise.all([whatsappSaidNo(plannedId), whatsappHoldOf(plannedId)]);

      const cycles = engagements.map((row) => {
        const id = typeof row.id === 'string' ? row.id : '';
        const appointment = appointmentByEngagement.get(id);
        return {
          cycle_number: typeof row.cycle_number === 'number' ? row.cycle_number : null,
          state: typeof row.state === 'string' ? row.state : 'unknown',
          state_reason: typeof row.state_reason === 'string' ? row.state_reason : null,
          version: typeof row.version === 'number' ? row.version : null,
          no_answer_attempts: typeof row.no_answer_attempts === 'number' ? row.no_answer_attempts : null,
          no_answer_limit: typeof row.no_answer_limit === 'number' ? row.no_answer_limit : null,
          reconnects_used: typeof row.reconnects_used === 'number' ? row.reconnects_used : null,
          provider_failures: typeof row.provider_failures === 'number' ? row.provider_failures : null,
          next_eligible_at: typeof row.next_eligible_at === 'string' ? row.next_eligible_at : null,
          last_attempt_at: typeof row.last_attempt_at === 'string' ? row.last_attempt_at : null,
          terminal_at: typeof row.terminal_at === 'string' ? row.terminal_at : null,
          created_at: typeof row.created_at === 'string' ? row.created_at : null,
          updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
          has_session: typeof row.session_id === 'string',
          has_assessment: typeof row.session_id === 'string' && scoredSessions.has(row.session_id),
          ...(saidNo && id === plannedId ? { whatsapp_said_no: true } : {}),
          ...(hold !== null && id === plannedId ? { whatsapp_hold: hold } : {}),
          appointment: appointment ? {
            appointment_id: typeof appointment.id === 'string' ? appointment.id : null,
            starts_at: typeof appointment.starts_at === 'string' ? appointment.starts_at : null,
            ends_at: typeof appointment.ends_at === 'string' ? appointment.ends_at : null,
            status: typeof appointment.status === 'string' ? appointment.status : null,
            source: typeof appointment.source === 'string' ? appointment.source : null,
            version: typeof appointment.version === 'number' ? appointment.version : null,
          } : null,
        };
      });
      const current = cycles.find((cycle) => cycle.terminal_at === null) ?? cycles[0] ?? null;
      await recordAudit(req, 'resource.read', 200, {
        metadata: { resource: 'phone_screening_cycles', cycle_count: cycles.length },
      });
      res.json({ ok: true, enabled: true, cycles, current_cycle: current?.cycle_number ?? null });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_read_error' });
    }
  },
);

// Request a new immutable phone cycle. The browser supplies only a bounded
// reason and idempotency key; the database resolves the application link and
// enforces the terminal-state, consent, cooldown and cycle-limit policy.
candidatesRouter.post(
  '/:id/phone-rescreens',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  validateBody(phoneRescreenBodySchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    let candidateQuery = supabase
      .from('candidates')
      .select('id,owner_id')
      .eq('id', req.params.id);
    const ownerId = ownerFilterOf(req.authUser);
    if (ownerId !== null) candidateQuery = candidateQuery.eq('owner_id', ownerId);
    const { data: candidate, error: candidateError } = await candidateQuery.maybeSingle();
    if (candidateError || !candidate) {
      res.status(404).json({ ok: false, error: 'candidate_not_found' });
      return;
    }

    const body = req.body as { request_id: string; reason: string };
    try {
      const { data, error } = await supabase.rpc('request_phone_rescreen', {
        p_candidate_id: req.params.id,
        p_reason: body.reason,
        p_request_id: body.request_id,
        p_source: 'hr_manual',
        p_actor_id: req.authUser?.id ?? null,
        p_now: new Date().toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_rescreen_unavailable' });
        return;
      }
      const status = data && typeof data === 'object' && 'status' in data
        ? String((data as { status?: unknown }).status)
        : 'unknown_status';
      if (status === 'ok' || status === 'already_requested') {
        await recordAudit(req, 'resource.create', 202, {
          metadata: { resource: 'phone_rescreen', outcome: status },
        });
        res.status(202).json({
          ok: true,
          status,
          cycle_number: typeof (data as { cycle_number?: unknown })?.cycle_number === 'number'
            ? (data as { cycle_number: number }).cycle_number : null,
          // 0114 (C6): what the prerequisite evaluator said about the new
          // cycle (eligible, scheduled_next_window, or a stable reason it is
          // still pending). null on a replay that evaluated nothing.
          prerequisite_status: prerequisiteStatus(data),
        });
        // M045 S3: a new cycle may be dialable now (no-op unless LOOP_WAKE_MODE and PHONE_WAKE_MODE are on).
        wake('phone:due');
        return;
      }
      await recordAudit(req, 'resource.create', 409, {
        metadata: { resource: 'phone_rescreen', outcome: status },
      });
      res.status(409).json({ ok: false, error: 'phone_rescreen_refused', status });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_rescreen_unavailable' });
    }
  },
);

// Arm a single candidate-scoped production test while the global operator
// pause remains raised. If the candidate already has a live non-terminal
// engagement (0081: `eligible` or a `scheduled` due appointment), the exclusive
// ten-minute gate is armed on THAT existing cycle — no new rescreen cycle is
// minted. Only a candidate with no active cycle takes the original path, which
// creates the immutable rescreen intent first and then arms. Either way,
// admission (admit_phone_attempt) consumes the gate atomically and re-checks
// every consent/allowlist/number/window/lease/capacity/cap prerequisite.
candidatesRouter.post(
  '/:id/phone-test-gate',
  requireRole('admin'),
  validateParams(candidateIdParamSchema),
  validateBody(phoneTestGateBodySchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    const candidateId = req.params.id;
    const actorId = req.authUser?.id;
    if (!actorId) {
      res.status(403).json({ ok: false, error: 'admin_identity_required' });
      return;
    }
    const { request_id: requestId } = req.body as { request_id: string };
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);

    // Helper: arm the exclusive gate on a resolved engagement and answer with
    // the shared 202 shape. Both the existing-engagement branch and the
    // fresh-rescreen branch below funnel through this so the arm status matrix,
    // the audit call and the response contract stay identical. The new
    // `test_gate_appointment_not_due` refusal (a `scheduled` engagement whose
    // slot is not currently due, 0081) is mapped exactly like the other gate
    // refusals: a 409 carrying its status, mirroring `phone_test_gate_refused`.
    const armGate = async (
      engagementId: string,
      cycleNumber: unknown,
    ): Promise<boolean> => {
      const { data: gate, error: gateError } = await supabase.rpc('arm_phone_test_gate', {
        p_candidate_id: candidateId,
        p_engagement_id: engagementId,
        p_actor_id: actorId,
        p_request_id: requestId,
        p_expires_at: expiresAt.toISOString(),
        p_now: now.toISOString(),
      });
      if (gateError) {
        res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
        return true;
      }
      const status = rpcStatus(gate);
      if (status !== 'ok' && status !== 'already_armed') {
        res.status(409).json({ ok: false, error: 'phone_test_gate_refused', status });
        return true;
      }
      await recordAudit(req, 'resource.update', 202, {
        metadata: { resource: 'phone_test_gate', outcome: status },
      });
      res.status(202).json({
        ok: true,
        status: 'armed',
        engagement_id: engagementId,
        cycle_number: typeof cycleNumber === 'number' ? cycleNumber : null,
      });
      // M045 S3: the armed test call may be due now (no-op unless LOOP_WAKE_MODE and PHONE_WAKE_MODE are on).
      wake('phone:due');
      return true;
    };

    try {
      // Owner-test the EXISTING engagement when one is live. Minting a fresh
      // rescreen cycle refuses with `active_cycle` whenever the candidate
      // already has a non-terminal cycle (e.g. a `scheduled` due appointment),
      // which is exactly the legitimate owner-test case.
      //
      // SECURITY: this gate is a bypass of the global operator pause, so the
      // engagement it arms MUST be unambiguous. A candidate can hold MULTIPLE
      // non-terminal engagements — `cycle_number` is unique only PER
      // application_link (0057 uq_phone_engagements_application_cycle), and a
      // candidate can have several ashby_application_links — so an
      // order-by-cycle_number-limit-1 could arm the pause-bypass on the WRONG
      // application's engagement. We therefore fetch ALL non-terminal
      // engagements and FAIL CLOSED on ambiguity:
      //   * 0 non-terminal          -> fresh rescreen->arm path (below).
      //   * a waiting one           -> not counted: a round the candidate opened by writing or ringing is dialled by
      //                                nothing (`inbound_only`, 0256/0268); the rescreen below takes it over.
      //   * exactly 1, armable       -> arm THAT engagement in place.
      //   * exactly 1, non-armable   -> 409, never fall through to rescreen.
      //   * more than 1              -> 409, never guess which one.
      const { data: liveRows, error: existingError } = await supabase
        .from('phone_engagements')
        .select('id,state,application_link_id,cycle_number,inbound_only')
        .eq('candidate_id', candidateId)
        .is('terminal_at', null);
      if (existingError) {
        res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
        return;
      }
      const nonTerminal = ((Array.isArray(liveRows) ? liveRows : []) as Array<{
        id?: unknown; state?: unknown; application_link_id?: unknown; cycle_number?: unknown; inbound_only?: unknown;
      }>).filter((row) => !(row.inbound_only === true && row.state === 'eligible'));

      if (nonTerminal.length > 1) {
        // Ambiguous: an owner test must never arm a pause-bypass on a guessed
        // engagement. Report the count and states, not identifiers.
        res.status(409).json({
          ok: false,
          error: 'phone_test_gate_ambiguous_engagement',
          count: nonTerminal.length,
          states: nonTerminal.map((r) => (typeof r.state === 'string' ? r.state : 'unknown')),
        });
        return;
      }

      if (nonTerminal.length === 1) {
        const only = nonTerminal[0];
        const onlyId = typeof only.id === 'string' ? only.id : null;
        const onlyState = typeof only.state === 'string' ? only.state : null;
        if (!onlyId) {
          res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
          return;
        }
        // `eligible` and `scheduled` are the only gate-armable non-terminal
        // states (0081). Any other live state (dialing, in_call, reconnecting,
        // awaiting_retry, pending_prereqs, …) is not an owner-test target, and
        // we refuse rather than minting a SECOND cycle for the same live
        // engagement (which would re-trigger the very `active_cycle` bug this
        // route fixes).
        if (onlyState === 'eligible' || onlyState === 'scheduled') {
          await armGate(onlyId, only.cycle_number);
          return;
        }
        res.status(409).json({
          ok: false,
          error: 'phone_test_gate_engagement_not_armable',
          state: onlyState ?? 'unknown',
        });
        return;
      }

      // Zero non-terminal engagements (a waiting round aside): a genuinely fresh candidate. Keep the
      // original rescreen->arm path unchanged.
      const { data: rescreen, error: rescreenError } = await supabase.rpc('request_phone_rescreen', {
        p_candidate_id: candidateId,
        p_reason: 'technical_issue',
        p_request_id: requestId,
        p_source: 'hr_manual',
        p_actor_id: actorId,
        p_now: now.toISOString(),
      });
      if (rescreenError) {
        res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
        return;
      }
      const rescreenStatus = rpcStatus(rescreen);
      if (rescreenStatus !== 'ok' && rescreenStatus !== 'already_requested') {
        res.status(409).json({ ok: false, error: 'phone_rescreen_refused', status: rescreenStatus });
        return;
      }
      const engagementId = rescreen && typeof rescreen === 'object' && 'engagement_id' in rescreen
        ? (rescreen as { engagement_id?: unknown }).engagement_id : undefined;
      if (typeof engagementId !== 'string') {
        res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
        return;
      }
      const cycleNumber = rescreen && typeof rescreen === 'object' && 'cycle_number' in rescreen
        ? (rescreen as { cycle_number?: unknown }).cycle_number : null;
      // 0114 (C6): request_phone_rescreen now runs the prerequisite evaluator
      // and reports its verdict. Only an `eligible` or `scheduled_next_window`
      // child is an owner-test target; anything else (consent, mapping,
      // ingestion, duplicate hold, ...) would only be refused by the arm as
      // not armable, so answer with the real reason and do NOT arm.
      // NOTE: the rescreen cycle is already COMMITTED at this point (the RPC
      // is its own transaction). It consumes one of the 3 cycle slots and
      // stays pending_prereqs; a retry with the same request_id replays it
      // (and self-heals it once the prerequisite is met) instead of minting
      // another. A null status (a replay that evaluated nothing, or a pre-0114
      // database) falls through to the arm, which re-checks the state itself.
      const prereq = prerequisiteStatus(rescreen);
      if (prereq !== null && !TEST_GATE_ARMABLE_PREREQUISITES.has(prereq)) {
        res.status(409).json({
          ok: false,
          error: 'phone_test_gate_prereqs_unmet',
          status: prereq,
          engagement_id: engagementId,
          cycle_number: typeof cycleNumber === 'number' ? cycleNumber : null,
        });
        return;
      }
      await armGate(engagementId, cycleNumber);
    } catch {
      res.status(503).json({ ok: false, error: 'phone_test_gate_unavailable' });
    }
  },
);

/** The candidate's one first call still waiting on its checks: its application link, or null. */
async function waitingCallLink(candidateId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('phone_engagements')
    .select('application_link_id')
    .eq('candidate_id', candidateId)
    .eq('state', 'pending_prereqs')
    .is('terminal_at', null)
    .limit(2);
  if (error) throw error;
  return Array.isArray(data) && data.length === 1
    ? (data[0] as { application_link_id: string }).application_link_id : null;
}

// A wrong-number cycle may be resumed only after an admin or an interviewer verifies a
// replacement number. The value is sent to the SQL boundary and never echoed,
// logged or placed in an audit payload.
candidatesRouter.post(
  '/:id/phone-number-verification',
  requireRole('interviewer'),
  validateParams(candidateIdParamSchema),
  validateBody(phoneVerificationBodySchema),
  async (req, res) => {
    if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
      res.status(503).json({ ok: false, error: 'phone_screening_disabled' });
      return;
    }
    const body = req.body as { phone_e164: string };
    try {
      const waitingLink = await waitingCallLink(req.params.id);
      if (waitingLink) {
        // Christy opens by confirming the name: a first call never goes out without one.
        const { data: person, error: personError } = await supabase
          .from('candidates').select('name').eq('id', req.params.id).maybeSingle();
        if (personError) throw personError;
        if (person && !String((person as { name?: unknown }).name ?? '').trim()) {
          res.status(409).json({ ok: false, error: 'candidate_name_missing' });
          return;
        }
      }
      const { data, error } = await supabase.rpc('verify_candidate_phone', {
        p_candidate_id: req.params.id,
        p_phone_e164: body.phone_e164,
        p_actor_id: req.authUser?.id ?? null,
        p_now: new Date().toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'phone_verification_unavailable' });
        return;
      }
      const status = data && typeof data === 'object' && 'status' in data
        ? String((data as { status?: unknown }).status)
        : 'unknown_status';
      if (status === 'ok') {
        // The waiting call is checked by the profile job, which reads the application in Ashby
        // again first: a person archived or moved on there is never called from here.
        if (waitingLink) await enqueueNumberSavedCheck(new Queue(new PgAdapter(supabase as never)), waitingLink);
        res.json({ ok: true, rechecking: waitingLink !== null });
        return;
      }
      res.status(status === 'candidate_not_found' ? 404 : 409).json({
        ok: false,
        error: 'phone_verification_refused',
        status,
      });
    } catch {
      res.status(503).json({ ok: false, error: 'phone_verification_unavailable' });
    }
  },
);

// Candidate detail incl. latest assessment + session list — viewer and above.
// Which candidates a caller may open is lib/candidate-scope.ts's rule, which the business-impact list follows too (D-M031-5).
candidatesRouter.get('/:id', requireRole('viewer'), validateParams(candidateIdParamSchema), async (req, res, next) => {
  let q = supabase
    .from('candidates')
    .select('*')
    .eq('id', req.params.id);

  const scope = candidateScope(req.authUser);
  if (scope.kind === 'owner') {
    q = q.eq('owner_id', scope.ownerId);
  }

  const { data: candidate, error } = await q.single();
  if (error) return res.status(404).json({ error: 'Candidate not found' });

  // The same four phone-progress fields the list carries, from the same
  // helper, read only for the candidate just authorized above. Started now and
  // awaited at the end; it never rejects and degrades to unknown (all null).
  const candidateId = (candidate as { id?: unknown } | null)?.id;
  const authorizedId = typeof candidateId === 'string' ? candidateId : req.params.id;
  const phoneProgressPromise = loadCandidatePhoneProgress([authorizedId]);
  // The list's intake rule, from the same helper, for the same candidate.
  // Never rejects; a failed read is null. `ashby_phone_applied_at` needs no
  // read: `select('*')` carries it, and it is a time, never a number.
  const intakeTypePromise = loadCandidateIntakeType(
    authorizedId,
    (candidate as { resume_id?: unknown } | null)?.resume_id,
  );
  // Lead lane (0218), the list's rule for the same candidate; null for none or a failed read.
  const leadLanePromise = loadListLeadLanes([authorizedId]);
  // M045 S13: every read below that needs only the authorized candidate starts
  // now, together, and is awaited where its answer is used: the assessments,
  // the role's title (`role_title`, the roles list's own visibility rule) and,
  // with CANDIDATE_WORD_COUNT_MODE=sql, the word counts (migration 0185).
  // Nothing here is read before the candidate read above has authorized it.
  // The reads that need the session ids (the turns, the legs, the marks) start
  // together once the sessions are in. The answer is unchanged byte for byte,
  // plus `role_title` at its end.
  //
  // A PostgREST builder sends nothing until it is awaited: `Promise.resolve`
  // sends it now. The no-op `catch` only keeps a rejection, if one ever came
  // before the await below, from counting as unhandled; the await still
  // throws it exactly where the sequential read used to.
  const assessmentsPromise = Promise.resolve(supabase
    .from('assessments')
    .select('*')
    .eq('candidate_id', req.params.id)
    .order('created_at', { ascending: false }));
  assessmentsPromise.catch(() => {});
  const roleTitlePromise = loadCandidateRoleTitle(
    (candidate as { role_id?: unknown } | null)?.role_id,
    req.authUser,
  );
  const sqlWordCountsPromise = candidateWordCountMode() === 'sql'
    ? readSessionWordCounts(authorizedId)
    : Promise.resolve(null);

  const { data: sessions, error: sessionsError } = await supabase
    .from('call_sessions')
    .select('*')
    .eq('candidate_id', req.params.id)
    .order('started_at', { ascending: false });
  // The page must never say "no calls yet" or "no scorecard" because a read failed (the assessments below too).
  if (sessionsError) {
    logDbError('error', 'candidate_sessions_read_failed', sessionsError);
    return next(new Error('candidate_sessions_read_failed'));
  }

  /**
   * How many words the CANDIDATE said, per session.
   *
   * `duration_sec` is wall clock from session start to finalize
   * (agent.py:9775) — the bot's speech, the candidate's, the ring and every
   * silence. It is NOT talk time, and reading it as engagement inverts the
   * truth on exactly the calls that matter: Praveetha's 2026-09-10 screen had
   * 8 of 8 bot turns barged-in and truncated, and its wall clock reads as a
   * long healthy conversation.
   *
   * Real talk time is not derivable from what is stored. `transcript_turns`
   * DOES carry a turn-start anchor — `turn_started_at_ms`, added by 0026 and
   * used by the seekable transcript to derive `start_offset_sec` — so the
   * earlier claim here of "no audio offsets" was wrong; the conclusion
   * happened to survive its reason. What is missing is a speech-END anchor.
   * Differencing consecutive starts would charge each answer with the
   * endpointing pause that follows it (0.4-2.5s, a 50% error on a
   * five-second answer), give the final turn nothing at all, and return null
   * for every legacy row. `created_at` is worse still: the writes are batched,
   * so differencing it would look precise and be fiction. Words the candidate actually said are
   * derivable, honest, and separate a talkative candidate from a silent one.
   *
   * Counted here rather than in the client because the turns are not in this
   * payload and fetching them per session would be one round trip per call.
   */
  const sessionIds = (sessions ?? []).map((s) => (s as { id: string }).id);
  /** Candidate words per session. */
  const wordsBySession = new Map<string, number>();
  /**
   * Sessions that have ANY transcript row, whoever spoke.
   *
   * This is what separates "the candidate said nothing" from "we hold no
   * transcript for this call". Both produce zero candidate turns, and only the
   * first is a fact about the candidate — so a count is reported only for a
   * session that demonstrably has a transcript.
   */
  const transcribedSessions = new Set<string>();
  /**
   * Cleared if the turn read fails. A partial count is WORSE than no count: it
   * renders as a confident low number against a real candidate, and nothing on
   * screen would say it came from a failed read.
   */
  let wordCountsUsable = true;

  // PAGE and MAX_PAGES are the turn read's (below); the SQL count keeps its cap.
  const PAGE = 500;
  const MAX_PAGES = 200;
  const countWordsFromTurns = async (): Promise<void> => {
    // PAGINATED, AND THE PAGE IS DELIBERATELY SMALLER THAN THE CAP.
    //
    // PostgREST truncates a response at `max_rows` and signals it in no way
    // the client can see — it simply returns fewer rows. This loop stops when
    // a page comes back short, so a PAGE equal to the cap is a trap: every
    // page would come back short, the loop would stop after the first, and the
    // count would be silently low for exactly the talkative candidates this
    // figure exists to identify. `app/supabase/config.toml` sets max_rows to
    // 1000, so 500 leaves the terminator meaningful with room for that value
    // to be halved before anyone has to think about it again.
    //
    // A hard iteration cap sits underneath: if the data ever outgrows it, the
    // count is marked unusable rather than reported short. A missing badge is
    // recoverable; a confident wrong number is not.
    let pages = 0;
    for (let from = 0; ; from += PAGE) {
      if (pages >= MAX_PAGES) {
        wordCountsUsable = false;
        break;
      }
      pages += 1;
      const { data: turns, error } = await supabase
        .from('transcript_turns')
        .select('session_id, speaker, text, is_gate')
        .in('session_id', sessionIds)
        // CONSENT-GATE TURNS ARE NOT THE INTERVIEW. 0067 added `is_gate` to
        // separate the identity-and-consent handshake from the screening
        // itself, and the scorer excludes it. Counting "yes" and "yes, this
        // is <name>" as words the candidate spoke put this badge on a
        // different population from every other number on the page — most
        // visibly on a call that DIED at the gate, where it would report a
        // word count for an interview that never started.
        //
        // `is not true` rather than `= false`: the column is nullable and
        // every row written before 0067 carries null.
        .not('is_gate', 'is', true)
        // Ordered on the (session_id, turn_index) index this table already
        // carries: pagination needs a TOTAL order to not skip or repeat rows,
        // and the uuid primary key would give one only by sorting every match.
        .order('session_id', { ascending: true })
        .order('turn_index', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) {
        wordCountsUsable = false;
        break;
      }
      const rows = (turns ?? []) as Array<{
        session_id: string;
        speaker: string | null;
        text: string | null;
      }>;
      for (const turn of rows) {
        transcribedSessions.add(turn.session_id);
        if (turn.speaker !== 'candidate') continue;
        const words = (turn.text ?? '').trim().split(/\s+/).filter(Boolean).length;
        wordsBySession.set(turn.session_id, (wordsBySession.get(turn.session_id) ?? 0) + words);
      }
      if (rows.length < PAGE) break;
    }
  };

  /**
   * The same three facts (words per session, which sessions have a
   * transcript, whether the count is usable), from the turns or, with
   * CANDIDATE_WORD_COUNT_MODE=sql, from one call of 0185's
   * `candidate_session_word_counts`, which counts in SQL with this split rule.
   * A failed or malformed call counts from the turns instead.
   */
  const countWords = async (): Promise<void> => {
    if (sessionIds.length === 0) return;
    const sqlCounts = await sqlWordCountsPromise;
    if (!sqlCounts) {
      await countWordsFromTurns();
      return;
    }
    let turns = 0;
    for (const [sessionId, counted] of sqlCounts) {
      turns += counted.turns;
      transcribedSessions.add(sessionId);
      wordsBySession.set(sessionId, counted.words);
    }
    // The turn read gives up past MAX_PAGES pages of PAGE turns (100,000 or
    // more): no count then, from either read.
    if (turns >= PAGE * MAX_PAGES) wordCountsUsable = false;
  };

  // M013 S02 (T07): recorded / connected facts per session, from its legs.
  // These replace `duration_sec` as the header's call length: for a phone
  // session that column summed every leg up to the lease reclaim (9f60523d:
  // 443 s for 53 s + 18 s of audio).
  // Reviewed / Not reviewed (0171): each session's mark, or null. A failed read leaves `review_mark` off
  // every session, so the page shows no review control rather than a wrong one.
  // The three need only the session ids, so they run together (M045 S13).
  // 0269: with them, which open phone interviews wait for their next call (a read only when one is open).
  const [, recordedFacts, sessionMarks, betweenCalls] = await Promise.all([
    countWords(),
    loadSessionRecordedFacts(sessionIds),
    readPhoneMarks(supabase, sessionIds),
    sessionsBetweenCalls(supabase, sessions ?? []),
  ]);
  if (sessionMarks === null) logReviewMarksUnavailable('candidate_detail');
  const { data: assessments, error: assessmentsError } = await assessmentsPromise;
  if (assessmentsError) {
    logDbError('error', 'candidate_assessments_read_failed', assessmentsError);
    return next(new Error('candidate_assessments_read_failed'));
  }
  const viewerRole = req.authUser?.appRole;
  const viewerId = req.authUser?.id;

  // `select('*')` returns `phone_raw`, `phone_e164` AND the `parsed` blob, all
  // three of which carry the same number. One helper covers all three so a
  // future column cannot be redacted in one route and forgotten in another.
  const phoneProgress = await phoneProgressPromise;
  const intakeType = await intakeTypePromise;
  const roleTitle = await roleTitlePromise;
  const leadLanes = await leadLanePromise;
  res.json({
    candidate: {
      ...redactCandidatePhone(candidate as Record<string, unknown>, req.authUser?.appRole),
      ...phoneProgressFields(phoneProgress, authorizedId, req.authUser?.appRole),
      intake_type: intakeType,
      lead_lane: leadLanes?.get(authorizedId) ?? null,
    },
    sessions: (sessions ?? []).map((session) => {
      const row = session as Record<string, unknown>;
      const id = row.id as string;
      // NULL, not 0, when the number cannot be stood behind. 0 is a claim
      // about the candidate — "they said nothing" — and is made only for a
      // session that has a transcript, read in full.
      const words =
        wordCountsUsable && transcribedSessions.has(id) ? (wordsBySession.get(id) ?? 0) : null;
      const sessionFacts = recordedFacts?.get(id) ?? NULL_SESSION_RECORDED_FACTS;
      // The recording rule of the attempt history: a caller who may not read
      // the session learns nothing about its audio. The connected facts are
      // call facts, like duration_sec, and stay.
      const mayReadRecording = !isOwnerLimited(viewerRole)
        || (typeof row.owner_id === 'string' && row.owner_id === viewerId);
      return {
        ...row,
        candidate_words: words,
        recorded_total_sec: mayReadRecording ? sessionFacts.recorded_total_sec : null,
        recorded_legs: mayReadRecording ? sessionFacts.recorded_legs : null,
        recorded_unknown_legs: mayReadRecording ? sessionFacts.recorded_unknown_legs : null,
        connected_complete: sessionFacts.connected_complete,
        connected_total_sec: sessionFacts.connected_total_sec,
        connected_unobserved_legs: sessionFacts.connected_unobserved_legs,
        connected_detected_legs: sessionFacts.connected_detected_legs,
        connected_open_legs: sessionFacts.connected_open_legs,
        ...(sessionMarks ? { review_mark: sessionMarks.get(id) ?? null } : {}),
        ...(betweenCalls.has(id) ? { between_calls: true } : {}),
      };
    }),
    assessments: assessments ?? [],
    // M045 S13: the title of the candidate's role, so the page need not load
    // every role (null: no role, not visible to this person, or a failed read).
    role_title: roleTitle,
  });
});
