/**
 * lib/candidate-facts/compute.ts — the facts of a batch of candidates, computed with the legacy
 * list's own reads and reductions (M045 S9).
 *
 * Every derived value comes from lib/candidate-list-enrichment.ts: the latest phone assessment (R1
 * rounds excluded), the newest Ashby link's resume review, intake type and job mapping, the phone
 * progress reduction and the review state, all built by `buildCandidateListRow`, the function that
 * builds each legacy list row. Built as an ADMIN row (nothing redacted); a reader applies the role
 * (the phone reason to staff only; a viewer's status key from `status_key_viewer`).
 *
 * The one difference from the legacy list is failure: the list DEGRADES a failed read (dial_count
 * null, no job fields, no review fields) so a page still renders, while a stored fact must never be
 * a degraded one. Here any failed or truncated read fails the whole batch, and the refresher
 * releases its marks to be tried again. The single exception is the legacy list's own "unknown"
 * that is not a failure: a phone batch whose engagements reach the PostgREST row cap, or a
 * malformed attempts payload, is stored as unknown (dial_count null), exactly as the list shows it.
 *
 * The rubric (0183, stored since 0194) is read by the legacy list's own read (loadListRubrics: the
 * ratings of each latest assessment, 500 ids per call, none for a decision-blocked candidate) and set by
 * the same row builder (rubricFields). When the batch's rubric read fails it is retried one candidate
 * at a time, so one candidate whose ratings cannot be read never holds back the others: that candidate
 * is answered in `failed` (`rubric_read`) and backed off alone. When the first reads one by one all fail
 * too (an outage, not one candidate), the whole batch fails (`rubric_read`).
 *
 * The TA decision (0198) is read by the same loader as the legacy list (loadListTaDecisions: one call to
 * the SQL rule per 500 latest sessions), ONCE for the whole batch, and set by the same row builder. A
 * failed read fails the whole batch (`ta_decision_read`): the refresher splits it and backs it off, and
 * a wrong null is never stored. Not read while CANDIDATE_TA_DECISION is off (the row then holds null and
 * the refresher writes with apply_v2, which writes the column as null).
 *
 * The Ashby position (0207) is read by the same loader as the legacy list (loadListAshbyPositions: one call
 * to the SQL rule per 500 candidates), ONCE for the whole batch; the group, its sub-status (staff and
 * viewer) and the scorecard date are then set by the same function as the legacy row (groupFields over
 * candidate-group.ts). A failed read fails the whole batch (`position_read`): never a stored group
 * computed without the position.
 *
 * The candidate's name is read only to decide whether the row is an arriving shell; it is never
 * stored, logged or returned. No phone number or email is read at all.
 */
import { supabase } from '../supabase.js';
import { chunkIds, mapChunks } from '../id-batches.js';
import {
  NEVER_ENGAGED,
  PHONE_PROGRESS_ROW_CAP,
  PHONE_PROGRESS_SELECT,
  PHONE_PROGRESS_UNKNOWN,
  reducePhoneProgress,
  type PhoneProgress,
  type RawEngagementRow,
} from '../candidate-phone-progress.js';
import { readPhoneMarks, type ReviewMark } from '../review-marks.js';
import type { CandidateRubric } from '../candidate-rubric.js';
import {
  buildCandidateListRow,
  jobMappingByCandidate,
  latestAssessmentByCandidate,
  loadAssessmentRows,
  loadListRubrics,
  loadListTaDecisions,
  loadListAshbyPositions,
  groupFields,
  loadR1SessionIdsAmong,
  readCandidateLinkRows,
  resumeReviewByCandidate,
  type LatestAssessment,
  withoutR1Assessments,
  type ListCandidateRow,
  type ListEnrichment,
} from '../candidate-list-enrichment.js';
import { isTaDecisionEnabled, isTaDecision, type TaDecision } from '../candidate-ta-decision.js';
import { addedAtOf, candidateStatusKeyOf, isInFlightShellOf, viewerPhoneStateReason } from './status-key.js';
import type { CandidateFactsRow } from './facts.js';

/** The candidate columns the facts need. `name` only decides the arriving-shell flag. */
export const FACTS_CANDIDATE_COLUMNS = 'id,name,status,role_id,owner_id,created_at,decision_use_blocked_at,resume_id';

/** Why a batch could not be computed: a stable code for the log, never a driver message. */
export type ComputeFailure =
  | 'candidates_read'
  | 'assessments_read'
  | 'r1_exclusion_read'
  | 'links_read'
  | 'phone_read'
  | 'review_marks_read'
  | 'rubric_read'
  | 'ta_decision_read'
  | 'position_read'
  | 'compute_threw';

export type ComputeResult =
  /**
   * `failed`: candidates of the batch whose own read failed while the rest succeeded (today only the
   * rubric read, retried one by one after a failed batch read). They get no row: the refresher releases
   * them with a back-off and applies the others.
   */
  | { ok: true; rows: CandidateFactsRow[]; missing: string[]; failed?: Array<{ id: string; reason: ComputeFailure }> }
  | { ok: false; reason: ComputeFailure };

type CandidateRow = ListCandidateRow & {
  name?: unknown;
  status?: unknown;
  role_id?: unknown;
  owner_id?: unknown;
  created_at?: unknown;
  resume_id?: unknown;
};

async function readCandidates(ids: readonly string[]): Promise<CandidateRow[] | null> {
  const batches = await mapChunks(chunkIds(ids), async (chunk): Promise<CandidateRow[] | null> => {
    // One row per id (the primary key), so a batch of 100 answers at most 100 rows.
    const { data, error } = await supabase.from('candidates').select(FACTS_CANDIDATE_COLUMNS).in('id', chunk);
    if (error || !Array.isArray(data)) return null;
    return data as unknown as CandidateRow[];
  }, { stopWhen: (b) => b === null });
  if (batches.some((b) => !b)) return null;
  return (batches as CandidateRow[][]).flat();
}

/**
 * The legacy phone progress (the same select and reduction as loadCandidatePhoneProgress), except
 * that a failed read answers null instead of "unknown". Not read at all while
 * PHONE_SCREENING_ENABLED is off: every candidate is never engaged, as on the list.
 */
async function readPhoneProgressStrict(ids: readonly string[]): Promise<Map<string, PhoneProgress> | null> {
  if (process.env.PHONE_SCREENING_ENABLED !== 'true') {
    return new Map(ids.map((id) => [id, { ...NEVER_ENGAGED }]));
  }
  const batches = await mapChunks(chunkIds(ids), async (chunk): Promise<Map<string, PhoneProgress> | null> => {
    // Ordered (unlike the list's read) so a full tie between two cycles resolves the same way each
    // time: the reduction keeps the first of two equal cycles.
    const { data, error } = await supabase
      .from('phone_engagements')
      .select(PHONE_PROGRESS_SELECT)
      .in('candidate_id', chunk)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });
    if (error || !Array.isArray(data)) return null;
    // At the row cap the response may be truncated: the list reports such a chunk as unknown, and
    // so does the stored row (the drift check and the next change mark it again).
    if (data.length >= PHONE_PROGRESS_ROW_CAP) return new Map(chunk.map((id) => [id, { ...PHONE_PROGRESS_UNKNOWN }]));
    const reduced = reducePhoneProgress(data as RawEngagementRow[]);
    return new Map(chunk.map((id) => [id, reduced.get(id) ?? { ...NEVER_ENGAGED }]));
  }, { stopWhen: (b) => b === null });
  if (batches.some((b) => !b)) return null;
  const out = new Map<string, PhoneProgress>();
  for (const b of batches) for (const [id, p] of b ?? []) out.set(id, p);
  return out;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Reads in a row that may all fail before the one-by-one rubric retry calls it an outage. */
export const RUBRIC_RETRY_OUTAGE_AFTER = 3;

/**
 * The rubric read again, one candidate at a time (only candidates with a latest assessment and no
 * decision-use block read anything). Answers the ratings read and the candidates whose read still
 * failed, or null when the first RUBRIC_RETRY_OUTAGE_AFTER reads all failed (an outage).
 */
async function readRubricsOneByOne(
  latest: ReadonlyMap<string, LatestAssessment>,
  candidates: readonly CandidateRow[],
): Promise<{ rubrics: Map<string, CandidateRubric>; failed: string[] } | null> {
  const rubrics = new Map<string, CandidateRubric>();
  const failed: string[] = [];
  let succeeded = 0;
  for (const candidate of candidates) {
    const one = latest.get(candidate.id);
    if (!one || candidate.decision_use_blocked_at != null) continue;
    const read = await loadListRubrics(new Map([[candidate.id, one]]), [candidate]).catch(() => null);
    if (read === null) {
      failed.push(candidate.id);
      if (succeeded === 0 && failed.length >= RUBRIC_RETRY_OUTAGE_AFTER) return null;
      continue;
    }
    succeeded += 1;
    for (const [id, rubric] of read) rubrics.set(id, rubric);
  }
  return { rubrics, failed };
}

/** The facts of these candidates (ids of candidates that no longer exist are answered in `missing`). */
export async function computeCandidateFacts(candidateIds: readonly string[]): Promise<ComputeResult> {
  try {
    const ids = [...new Set(candidateIds)];
    if (ids.length === 0) return { ok: true, rows: [], missing: [] };

    const candidates = await readCandidates(ids);
    if (candidates === null) return { ok: false, reason: 'candidates_read' };
    const present = new Set(candidates.map((c) => c.id));
    const missing = ids.filter((id) => !present.has(id));
    const presentIds = [...present];
    if (presentIds.length === 0) return { ok: true, rows: [], missing };

    const assessments = await loadAssessmentRows(presentIds);
    if (assessments === null) return { ok: false, reason: 'assessments_read' };
    const phoneOnly = await withoutR1Assessments(assessments, loadR1SessionIdsAmong);
    if (phoneOnly === null) return { ok: false, reason: 'r1_exclusion_read' };
    const latest = latestAssessmentByCandidate(phoneOnly.rows);
    const reviewSessions = [...latest.values()].map((la) => la.session_id).filter((id): id is string => id !== null);

    const taOn = isTaDecisionEnabled();
    const [links, phoneProgress, reviewMarks, rubrics, taDecisions, positions] = await Promise.all([
      readCandidateLinkRows(presentIds, { tieBreak: true }).catch(() => null),
      readPhoneProgressStrict(presentIds).catch(() => null),
      (readPhoneMarks(supabase, reviewSessions) as Promise<Map<string, ReviewMark> | null>).catch(() => null),
      loadListRubrics(latest, candidates).catch(() => null),
      // TA decision (0198): once for the whole batch; not read while the switch is off.
      taOn ? loadListTaDecisions(latest, candidates).catch(() => null) : Promise.resolve(undefined),
      // Candidate groups (0207): once for the whole batch.
      loadListAshbyPositions(presentIds).catch(() => null),
    ]);
    if (links === null || links.failed || !links.complete) return { ok: false, reason: 'links_read' };
    if (phoneProgress === null) return { ok: false, reason: 'phone_read' };
    if (reviewMarks === null) return { ok: false, reason: 'review_marks_read' };
    if (taDecisions === null) return { ok: false, reason: 'ta_decision_read' };
    if (positions === null) return { ok: false, reason: 'position_read' };
    let rubricsRead = rubrics;
    const rubricFailed: string[] = [];
    if (rubricsRead === null) {
      const alone = await readRubricsOneByOne(latest, candidates);
      if (alone === null) return { ok: false, reason: 'rubric_read' };
      rubricsRead = alone.rubrics;
      rubricFailed.push(...alone.failed);
    }
    const failedSet = new Set(rubricFailed);

    const enrichment: ListEnrichment = {
      linkFacts: resumeReviewByCandidate(links.rows),
      linksComplete: true,
      // The job STATUS is never stored (a reader joins the mapping), so the mappings are not read.
      jobStatus: new Map(),
      jobId: new Map(),
      jobStatusKnown: false,
      latest,
      phoneProgress,
      reviewMarks,
      rubrics: rubricsRead,
      taDecisions,
    };
    const mappingByCandidate = jobMappingByCandidate(links.rows);

    const rows = candidates.filter((candidate) => !failedSet.has(candidate.id)).map((candidate): CandidateFactsRow => {
      const row = buildCandidateListRow(candidate, enrichment, 'admin') as Record<string, unknown>;
      const status = typeof candidate.status === 'string' ? candidate.status : '';
      const phoneState = text(row.phone_state);
      const reason = text(row.phone_state_reason);
      const statusKey = candidateStatusKeyOf({ status, phone_state: phoneState, phone_state_reason: reason });
      // The reason a viewer may see (status-key.ts): only stage_conflict.
      const viewerReason = viewerPhoneStateReason(reason);
      const statusKeyViewer = candidateStatusKeyOf({ status, phone_state: phoneState, phone_state_reason: viewerReason });
      const createdAt = String(candidate.created_at);
      const score = row.latest_score;
      // Candidate groups (0207): the staff group from the staff key, the viewer's from the viewer's (no
      // phone reason), with the legacy row's own function.
      const recommendation = text(row.latest_recommendation);
      const la = latest.get(candidate.id);
      const staffGroup = groupFields(positions, {
        id: candidate.id, status, phone_state: phoneState, phone_state_reason: reason, latest_recommendation: recommendation,
      }, la);
      const viewerGroup = groupFields(positions, {
        id: candidate.id, status, phone_state: phoneState, phone_state_reason: viewerReason, latest_recommendation: recommendation,
      }, la);
      return {
        candidate_id: candidate.id,
        role_id: text(candidate.role_id),
        owner_id: text(candidate.owner_id),
        created_at: createdAt,
        status,
        status_key: statusKey,
        status_key_viewer: statusKeyViewer,
        decision_blocked: candidate.decision_use_blocked_at != null,
        latest_session_id: latest.get(candidate.id)?.session_id ?? null,
        latest_recommendation: text(row.latest_recommendation),
        latest_score: typeof score === 'number' && Number.isFinite(score) ? score : null,
        resume_review: text(row.resume_review),
        intake_type: text(row.intake_type),
        ashby_job_mapping_id: mappingByCandidate.get(candidate.id) ?? null,
        dial_count: typeof row.dial_count === 'number' ? row.dial_count : null,
        phone_state: phoneState,
        phone_state_reason: reason,
        last_dialed_at: text(row.last_dialed_at),
        review_state: text(row.review_state),
        reviewed_at: text(row.reviewed_at),
        reviewed_by: text(row.reviewed_by),
        in_flight_shell: isInFlightShellOf({ name: candidate.name, resume_review: row.resume_review, intake_type: row.intake_type }),
        // The date added, for every candidate (version 5): the list's Date column.
        waiting_since: addedAtOf(createdAt),
        rubric: (row.rubric as CandidateRubric | null | undefined) ?? null,
        // Null whenever the recommendation is (the column's check): the row builder answers null then.
        ta_decision: isTaDecision(row.ta_decision) && text(row.latest_recommendation) !== null
          ? (row.ta_decision as TaDecision) : null,
        candidate_group: staffGroup.group ?? 'in_process',
        candidate_group_viewer: viewerGroup.group ?? 'in_process',
        group_sub: staffGroup.group_sub ?? null,
        group_sub_viewer: viewerGroup.group_sub ?? null,
        scorecard_at: staffGroup.scorecard_at,
      };
    });
    return rubricFailed.length > 0
      ? { ok: true, rows, missing, failed: rubricFailed.map((id) => ({ id, reason: 'rubric_read' as const })) }
      : { ok: true, rows, missing };
  } catch {
    // The thrown value is never logged: it can carry a driver message or a URL.
    return { ok: false, reason: 'compute_threw' };
  }
}
