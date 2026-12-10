/**
 * Review marks (0171): "a person reviewed this", shared by the team. One mark per phone screening
 * (`phone_review_marks`, keyed by its call_sessions id) and one per R1 round (`r1_review_marks`).
 *
 * The reads here never reject. Each answers `null` when it could not read every mark it was asked for,
 * and a caller then leaves its review fields out altogether, so the web shows no review control rather
 * than a list where everything looks unreviewed (the `ashby_job_status` contract of the candidate list).
 *
 * Who marked is a staff user id. The web says "You" or a short id, as it does for a note's author: HELLO
 * holds no staff names.
 */
import { chunkIds, mapChunks } from './id-batches.js';
import { createLogger } from './logger.js';

export const PHONE_REVIEW_MARKS = 'phone_review_marks';
export const R1_REVIEW_MARKS = 'r1_review_marks';

/** A mark as every response carries it. */
export interface ReviewMark {
  reviewed_at: string;
  reviewed_by: string;
}

/** An R1 round's mark. `stale`: it was made on an older attempt than the round's newest finished one. */
export interface R1ReviewMark extends ReviewMark {
  attempt_session_id: string | null;
  stale: boolean;
}

/** The list's word for a candidate's latest phone screening. Null: nothing to review yet, or withheld. */
export type ReviewState = 'reviewed' | 'not_reviewed';

type Row = Record<string, unknown>;

/** The narrow client surface these reads use (the service-role supabase client fits it). */
export interface ReviewMarksDb {
  from(table: string): any;
}

const logger = createLogger('review_marks');

export function logReviewMarksUnavailable(where: string): void {
  logger.warn('db_error', { error_category: 'review_marks_read', error_type: where });
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** A stored row as a mark, or null when it is not one. */
export function markOf(row: Row | null | undefined): ReviewMark | null {
  if (!row) return null;
  const reviewedAt = text(row.reviewed_at);
  const reviewedBy = text(row.reviewed_by);
  return reviewedAt && reviewedBy ? { reviewed_at: reviewedAt, reviewed_by: reviewedBy } : null;
}

/** Reads `keyColumn in ids` from `table` in id batches. Null when any batch failed. */
async function readByIds(db: ReviewMarksDb, table: string, keyColumn: string, columns: string, ids: readonly string[]): Promise<Row[] | null> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  try {
    const batches = await mapChunks(
      chunkIds(unique),
      async (chunk): Promise<Row[] | null> => {
        // One row per key (the primary key), so a batch of 100 ids answers at most 100 rows.
        const { data, error } = await db.from(table).select(columns).in(keyColumn, chunk);
        if (error || !Array.isArray(data)) return null;
        return data as Row[];
      },
      { stopWhen: (rows) => rows === null },
    );
    if (batches.some((rows) => !rows)) return null;
    return (batches as Row[][]).flat();
  } catch {
    return null;
  }
}

/** The marks of these phone sessions, by session id. Null when they could not all be read. */
export async function readPhoneMarks(db: ReviewMarksDb, sessionIds: readonly string[]): Promise<Map<string, ReviewMark> | null> {
  const rows = await readByIds(db, PHONE_REVIEW_MARKS, 'session_id', 'session_id, reviewed_at, reviewed_by', sessionIds);
  if (rows === null) return null;
  const marks = new Map<string, ReviewMark>();
  for (const row of rows) {
    const mark = markOf(row);
    const id = text(row.session_id);
    if (mark && id) marks.set(id, mark);
  }
  return marks;
}

/**
 * The list's state for one candidate. Appeal-blocked: neither (the list invites no decision while an
 * appeal stands). No phone scorecard, or one that names no session: neither, there is nothing to review.
 */
export function phoneReviewState(input: {
  blocked: boolean;
  latestSessionId: string | null | undefined;
  marks: ReadonlyMap<string, ReviewMark>;
}): { review_state: ReviewState | null; reviewed_at: string | null; reviewed_by: string | null } {
  if (input.blocked || !input.latestSessionId) return { review_state: null, reviewed_at: null, reviewed_by: null };
  const mark = input.marks.get(input.latestSessionId);
  if (!mark) return { review_state: 'not_reviewed', reviewed_at: null, reviewed_by: null };
  return { review_state: 'reviewed', reviewed_at: mark.reviewed_at, reviewed_by: mark.reviewed_by };
}

/**
 * An R1 mark as the review page shows it. Stale when it names an attempt other than the round's newest
 * finished one (a retake finished after it was marked, and the clear on re-open did not happen).
 */
export function r1MarkOf(row: Row | null | undefined, newestFinishedAttempt: string | null): R1ReviewMark | null {
  const mark = markOf(row);
  if (!mark || !row) return null;
  const attempt = text(row.attempt_session_id);
  return { ...mark, attempt_session_id: attempt, stale: attempt !== null && newestFinishedAttempt !== null && attempt !== newestFinishedAttempt };
}

/**
 * The R1 queue's FINISHED (lib/r1/queue.ts): completed, or ended short with a counted attempt. A round
 * is markable, and the review page offers its mark, only then.
 */
export function r1RoundFinished(round: { status?: unknown; attempts_counted?: unknown; expires_at?: unknown }, nowMs = Date.now()): boolean {
  const status = round.status;
  if (status === 'completed') return true;
  const counted = Number(round.attempts_counted) > 0;
  if (!counted) return false;
  if (status === 'cancelled' || status === 'expired') return true;
  // An open round whose link lapsed reads as expired (effectiveRoundStatus).
  const expires = typeof round.expires_at === 'string' ? Date.parse(round.expires_at) : Number.NaN;
  return (status === 'invited' || status === 'in_progress') && Number.isFinite(expires) && expires <= nowMs;
}
