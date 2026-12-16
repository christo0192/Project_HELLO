/**
 * ashby/assessment-evidence.ts — the four stored evidence columns of one
 * assessment, as both Ashby scorecard build sites read them (request 2A).
 *
 * A thin call's card opens with a line built from `evidence_grade`,
 * `evidence_reason`, `evidence_answered` and `evidence_planned`
 * (thin-scorecard.ts). The enqueue seam and the execute-time read must build
 * the same line, so both call this one read. It lives here, beside the Ashby
 * writer, and not in lib/scorecards/evidence.ts, whose bytes the phone-scorer
 * fence pins (r1-scorer-isolation.test.ts).
 *
 * TOLERANT, with the posture of `readAssessmentEvidenceGrade`: a missing column
 * (0114 not applied, or a stale PostgREST cache) reads as all null, which
 * callers treat as `decision`; any other error throws
 * `assessment_evidence_read_error` and callers fail closed.
 */

import {
  EVIDENCE_COLUMN_NAMES,
  isMissingColumnError,
  parseEvidenceGrade,
  parseEvidenceReason,
  type EvidenceGradeValue,
  type EvidenceReadClient,
  type EvidenceReason,
} from '../../lib/scorecards/evidence.js';

/** One row's four persisted evidence columns, narrowed. */
export interface StoredAssessmentEvidence {
  readonly grade: EvidenceGradeValue | null;
  readonly reason: EvidenceReason | null;
  readonly answered: number | null;
  readonly planned: number | null;
}

/** The columns {@link readAssessmentEvidence} selects, in one string. */
export const ASSESSMENT_EVIDENCE_SELECT = EVIDENCE_COLUMN_NAMES.join(', ');

const NONE: StoredAssessmentEvidence = Object.freeze({ grade: null, reason: null, answered: null, planned: null });

function storedCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Read one assessment's four evidence columns, tolerantly (see the module header). */
export async function readAssessmentEvidence(
  client: EvidenceReadClient,
  assessmentId: string,
): Promise<StoredAssessmentEvidence> {
  const { data, error } = await client
    .from('assessments')
    .select(ASSESSMENT_EVIDENCE_SELECT)
    .eq('id', assessmentId)
    .maybeSingle();
  if (error) {
    if (isMissingColumnError(error)) return NONE;
    throw new Error('assessment_evidence_read_error');
  }
  const row = (data ?? {}) as Record<string, unknown>;
  return {
    grade: parseEvidenceGrade(row.evidence_grade),
    reason: parseEvidenceReason(row.evidence_reason),
    answered: storedCount(row.evidence_answered),
    planned: storedCount(row.evidence_planned),
  };
}
