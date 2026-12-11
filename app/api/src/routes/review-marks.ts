/**
 * "Reviewed / Not reviewed" (0171): one press marks a phone screening or an R1 round reviewed for the
 * whole team, one press undoes it. No dialog, so both are idempotent:
 *
 *   PUT    /api/review-marks/phone/:sessionId   mark a phone screening reviewed
 *   DELETE /api/review-marks/phone/:sessionId   undo
 *   PUT    /api/review-marks/r1/:roundId        mark an R1 round reviewed
 *   DELETE /api/review-marks/r1/:roundId        undo
 *
 * WHO. The rule of a note (routes/notes.ts): admin on any candidate, an interviewer on a candidate they
 * own. A staff viewer and a shared viewer are refused before this router (viewerReadOnly,
 * sharedViewerGate). A missing target answers an interviewer the same 403 as someone else's, as the
 * round-notes read does, so an id tells them nothing.
 *
 * WHAT CAN BE MARKED.
 *   - A phone screening: one of the candidate's call sessions that is not an R1 attempt, and is either
 *     `completed` or carries a phone scorecard. The Candidates list judges the session of the latest phone
 *     scorecard, which the partial-scoring sweep can write on an `expired` session (0125), so the list's
 *     "Not reviewed" can always be marked from the candidate's page.
 *   - An R1 round that finished, as the R1 queue defines it (`r1RoundFinished`). A round that re-opens
 *     loses its mark in the database (0171's trigger); a mark that lands while it re-opens is taken back
 *     here (the round is read again after the write).
 * Anything else is 409 `not_reviewable`. An open appeal does not stop a mark: a mark is not a decision.
 *
 * IDEMPOTENT. A second mark keeps the first one's who and when. Undo of nothing answers the same as an
 * undo. An audit row (recordAudit) is written only when the state changed; audit_events is the history.
 * The audit is fail-closed, so when it cannot be written the change just made is undone before the 500:
 * the state and the audit never disagree. An R1 mark records the round's newest counted attempt, so the
 * review page can tell a mark made before a retake (`r1MarkOf`); marking such a stale mark again replaces it.
 */
import { Router, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireInterviewer } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';
import {
  PHONE_REVIEW_MARKS,
  R1_REVIEW_MARKS,
  logReviewMarksUnavailable,
  markOf,
  r1MarkOf,
  r1RoundFinished,
  type ReviewMark,
} from '../lib/review-marks.js';
import { markCandidateFactsDirty } from '../lib/candidate-facts/mark.js';

export { r1RoundFinished };

export const reviewMarksRouter = Router();

type Row = Record<string, unknown>;
type Actor = { id: string; appRole: string };

function forbiddenBody(): { error: { type: string; message: string } } {
  return { error: { type: 'authorization_error', message: 'Insufficient permissions' } };
}

const unavailable = (res: Response) => res.status(503).json({ error: 'service_unavailable' });

/** A missing target: 403 to an interviewer, as someone else's would be; 404 otherwise. */
function missing(res: Response, actor: Actor) {
  if (actor.appRole === 'interviewer') return res.status(403).json(forbiddenBody());
  return res.status(404).json({ error: 'not_found' });
}

/** The note rule: admin any candidate, an interviewer one they own. */
async function candidateWritable(candidateId: string, actor: Actor): Promise<'ok' | 'forbidden' | 'missing' | 'unavailable'> {
  const { data, error } = await supabase.from('candidates').select('id, owner_id').eq('id', candidateId).maybeSingle();
  if (error) return 'unavailable';
  if (!data) return 'missing';
  if (actor.appRole === 'admin') return 'ok';
  if (actor.appRole === 'interviewer' && (data as Row).owner_id === actor.id) return 'ok';
  return 'forbidden';
}

/**
 * Audit a change, or take it back. The audit is fail-closed (resource.update / resource.delete), so a
 * failure would leave a change with no audit row; `undo` puts the state back first, then the error
 * answers 500. An undo that fails too is logged; the error still answers 500.
 */
async function auditOrUndo(
  req: Request,
  event: 'resource.update' | 'resource.delete',
  metadata: Record<string, unknown>,
  undo: () => PromiseLike<{ error: unknown }>,
): Promise<void> {
  try {
    await recordAudit(req, event, 200, { metadata });
  } catch (error) {
    try {
      const { error: undoError } = await undo();
      if (undoError) logReviewMarksUnavailable('audit_undo_failed');
    } catch {
      logReviewMarksUnavailable('audit_undo_failed');
    }
    throw error;
  }
}

/** The round's newest finished attempt: the counted attempt with the highest number. Null: none, or unreadable. */
export async function newestFinishedAttempt(roundId: string): Promise<{ ok: true; sessionId: string | null } | { ok: false }> {
  const { data, error } = await supabase
    .from('interview_round_attempts')
    .select('session_id, attempt_number, created_at')
    .eq('round_id', roundId)
    .eq('counted', true)
    .order('attempt_number', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1);
  if (error || !Array.isArray(data)) return { ok: false };
  const first = data[0] as Row | undefined;
  return { ok: true, sessionId: typeof first?.session_id === 'string' ? first.session_id : null };
}

/**
 * Whose session this is, and is it a phone screening that can be reviewed: not an R1 attempt, and
 * either completed or scored (a phone scorecard names it).
 */
async function phoneTarget(sessionId: string): Promise<{ kind: 'ok'; candidateId: string; reviewable: boolean } | { kind: 'missing' } | { kind: 'unavailable' }> {
  const { data: session, error } = await supabase
    .from('call_sessions')
    .select('id, candidate_id, status, interview_round_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (error) return { kind: 'unavailable' };
  if (!session) return { kind: 'missing' };
  const row = session as Row;
  if (typeof row.candidate_id !== 'string') return { kind: 'missing' };
  const candidateId = row.candidate_id;
  if (row.interview_round_id != null) return { kind: 'ok', candidateId, reviewable: false };
  const attempt = await supabase.from('interview_round_attempts').select('session_id').eq('session_id', sessionId).maybeSingle();
  if (attempt.error) return { kind: 'unavailable' };
  if (attempt.data) return { kind: 'ok', candidateId, reviewable: false };
  if (row.status === 'completed') return { kind: 'ok', candidateId, reviewable: true };
  const scored = await supabase.from('assessments').select('id').eq('session_id', sessionId).limit(1);
  if (scored.error || !Array.isArray(scored.data)) return { kind: 'unavailable' };
  return { kind: 'ok', candidateId, reviewable: scored.data.length > 0 };
}

const PHONE_COLUMNS = 'session_id, candidate_id, reviewed_at, reviewed_by';

reviewMarksRouter.put('/phone/:sessionId', requireInterviewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const sessionId = toCanonicalUuid(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ error: 'invalid_id' });
    const actor = req.authUser!;
    const target = await phoneTarget(sessionId);
    if (target.kind === 'unavailable') return unavailable(res);
    if (target.kind === 'missing') return missing(res, actor);
    const access = await candidateWritable(target.candidateId, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());
    if (!target.reviewable) return res.status(409).json({ error: 'not_reviewable' });

    // First mark wins: a second press, or a colleague's at the same moment, keeps the first who and
    // when. The insert answers the row only when it wrote one, which is when the state changed.
    const written = await supabase
      .from(PHONE_REVIEW_MARKS)
      .upsert({ session_id: sessionId, candidate_id: target.candidateId, reviewed_by: actor.id }, { onConflict: 'session_id', ignoreDuplicates: true })
      .select(PHONE_COLUMNS);
    if (written.error) return unavailable(res);
    // M045 S9: phone_review_marks carries no trigger (0171), so the list read model is told here,
    // after the write and again after the audit (or its undo). Fire and forget; off in legacy mode.
    markCandidateFactsDirty([target.candidateId]);
    const insertedRow = Array.isArray(written.data) ? (written.data[0] as Row | undefined) : undefined;
    let mark: ReviewMark | null = markOf(insertedRow);
    if (!mark) {
      const { data: stored, error: readError } = await supabase.from(PHONE_REVIEW_MARKS).select(PHONE_COLUMNS).eq('session_id', sessionId).maybeSingle();
      if (readError) return unavailable(res);
      mark = markOf(stored as Row | null);
    }
    if (!mark) return unavailable(res);
    if (insertedRow) {
      try {
        await auditOrUndo(req, 'resource.update', { resource: 'phone_review_mark', action: 'mark', session_id: sessionId, candidate_id: target.candidateId },
          () => supabase.from(PHONE_REVIEW_MARKS).delete().eq('session_id', sessionId).eq('reviewed_by', actor.id).eq('reviewed_at', insertedRow.reviewed_at as string));
      } finally {
        markCandidateFactsDirty([target.candidateId]);
      }
    }
    res.json({ review_mark: mark });
  } catch (error) {
    next(error);
  }
});

reviewMarksRouter.delete('/phone/:sessionId', requireInterviewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const sessionId = toCanonicalUuid(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ error: 'invalid_id' });
    const actor = req.authUser!;
    // An undo is allowed whatever the session has become, so a mark can always be taken back.
    const { data: session, error } = await supabase.from('call_sessions').select('id, candidate_id').eq('id', sessionId).maybeSingle();
    if (error) return unavailable(res);
    const candidateId = typeof (session as Row | null)?.candidate_id === 'string' ? ((session as Row).candidate_id as string) : null;
    if (!candidateId) return missing(res, actor);
    const access = await candidateWritable(candidateId, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());

    const { data: removed, error: deleteError } = await supabase
      .from(PHONE_REVIEW_MARKS)
      .delete()
      .eq('session_id', sessionId)
      .select(PHONE_COLUMNS);
    if (deleteError) return unavailable(res);
    // M045 S9: as on the mark above (no trigger on phone_review_marks, 0171).
    markCandidateFactsDirty([candidateId]);
    const removedRow = Array.isArray(removed) ? (removed[0] as Row | undefined) : undefined;
    if (removedRow) {
      try {
        await auditOrUndo(req, 'resource.delete', { resource: 'phone_review_mark', action: 'undo', session_id: sessionId, candidate_id: candidateId },
          () => supabase.from(PHONE_REVIEW_MARKS).upsert(removedRow, { onConflict: 'session_id', ignoreDuplicates: true }));
      } finally {
        markCandidateFactsDirty([candidateId]);
      }
    }
    res.json({ review_mark: null });
  } catch (error) {
    next(error);
  }
});

/** The round, for a mark: missing, or its candidate and what the queue needs to call it finished. */
async function readRound(roundId: string): Promise<{ kind: 'ok'; round: Row } | { kind: 'missing' } | { kind: 'unavailable' }> {
  const { data, error } = await supabase
    .from('interview_rounds')
    .select('id, candidate_id, status, attempts_counted, expires_at')
    .eq('id', roundId)
    .maybeSingle();
  if (error) return { kind: 'unavailable' };
  if (!data || typeof (data as Row).candidate_id !== 'string') return { kind: 'missing' };
  return { kind: 'ok', round: data as Row };
}

const R1_COLUMNS = 'round_id, attempt_session_id, reviewed_at, reviewed_by';

reviewMarksRouter.put('/r1/:roundId', requireInterviewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const roundId = toCanonicalUuid(req.params.roundId);
    if (!roundId) return res.status(400).json({ error: 'invalid_id' });
    const actor = req.authUser!;
    const read = await readRound(roundId);
    if (read.kind === 'unavailable') return unavailable(res);
    if (read.kind === 'missing') return missing(res, actor);
    const candidateId = read.round.candidate_id as string;
    const access = await candidateWritable(candidateId, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());
    if (!r1RoundFinished(read.round)) return res.status(409).json({ error: 'not_reviewable' });
    const newest = await newestFinishedAttempt(roundId);
    if (!newest.ok) return unavailable(res);

    const written = await supabase
      .from(R1_REVIEW_MARKS)
      .upsert({ round_id: roundId, attempt_session_id: newest.sessionId, reviewed_by: actor.id }, { onConflict: 'round_id', ignoreDuplicates: true })
      .select(R1_COLUMNS);
    if (written.error) return unavailable(res);
    const insertedRow = Array.isArray(written.data) ? (written.data[0] as Row | undefined) : undefined;
    const readMark = async (): Promise<Row | null | 'failed'> => {
      const again = await supabase.from(R1_REVIEW_MARKS).select(R1_COLUMNS).eq('round_id', roundId).maybeSingle();
      return again.error ? 'failed' : (again.data as Row | null);
    };
    let stored: Row | null = insertedRow ?? null;
    if (!stored) {
      const again = await readMark();
      if (again === 'failed') return unavailable(res);
      stored = again;
    }
    let mark = r1MarkOf(stored, newest.sessionId);
    let replaced: Row | null = null;
    // A mark made on an older attempt (a retake finished since) says nothing about the newest one: this
    // press is the review of it, so it takes the stale mark's place. A concurrent press may swap it
    // first; then this one matches no row, and the mark read again is that press's.
    if (mark?.stale && stored) {
      const swap = await supabase
        .from(R1_REVIEW_MARKS)
        .update({ attempt_session_id: newest.sessionId, reviewed_by: actor.id, reviewed_at: new Date().toISOString() })
        .eq('round_id', roundId)
        .eq('attempt_session_id', stored.attempt_session_id as string)
        .select(R1_COLUMNS);
      if (swap.error) return unavailable(res);
      const swapped = Array.isArray(swap.data) ? (swap.data[0] as Row | undefined) : undefined;
      if (swapped) {
        replaced = stored;
        stored = swapped;
      } else {
        const again = await readMark();
        if (again === 'failed') return unavailable(res);
        stored = again;
      }
      mark = r1MarkOf(stored, newest.sessionId);
    }
    if (!mark || !stored) return unavailable(res);
    const mine = insertedRow !== undefined || replaced !== null;

    // A round that re-opened while this mark was on its way: the trigger cleared what was there before,
    // and this mark must not outlive the re-open either.
    if (mine) {
      const after = await readRound(roundId);
      if (after.kind === 'unavailable') return unavailable(res);
      if (after.kind === 'missing' || !r1RoundFinished(after.round)) {
        const takeBack = await supabase.from(R1_REVIEW_MARKS).delete().eq('round_id', roundId).eq('reviewed_by', actor.id)
          .eq('reviewed_at', stored.reviewed_at as string);
        if (takeBack.error) return unavailable(res);
        return res.status(409).json({ error: 'not_reviewable' });
      }
      const previous = replaced;
      const markedRow = stored;
      await auditOrUndo(req, 'resource.update', { resource: 'r1_review_mark', action: 'mark', round_id: roundId, candidate_id: candidateId },
        () => (previous
          ? supabase.from(R1_REVIEW_MARKS).update({ attempt_session_id: previous.attempt_session_id, reviewed_by: previous.reviewed_by, reviewed_at: previous.reviewed_at })
            .eq('round_id', roundId).eq('reviewed_at', markedRow.reviewed_at as string)
          : supabase.from(R1_REVIEW_MARKS).delete().eq('round_id', roundId).eq('reviewed_by', actor.id).eq('reviewed_at', markedRow.reviewed_at as string)));
    }
    res.json({ review_mark: mark });
  } catch (error) {
    next(error);
  }
});

reviewMarksRouter.delete('/r1/:roundId', requireInterviewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const roundId = toCanonicalUuid(req.params.roundId);
    if (!roundId) return res.status(400).json({ error: 'invalid_id' });
    const actor = req.authUser!;
    const read = await readRound(roundId);
    if (read.kind === 'unavailable') return unavailable(res);
    if (read.kind === 'missing') return missing(res, actor);
    const candidateId = read.round.candidate_id as string;
    const access = await candidateWritable(candidateId, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());

    const { data: removed, error: deleteError } = await supabase
      .from(R1_REVIEW_MARKS)
      .delete()
      .eq('round_id', roundId)
      .select(R1_COLUMNS);
    if (deleteError) return unavailable(res);
    const removedRow = Array.isArray(removed) ? (removed[0] as Row | undefined) : undefined;
    if (removedRow) {
      await auditOrUndo(req, 'resource.delete', { resource: 'r1_review_mark', action: 'undo', round_id: roundId, candidate_id: candidateId },
        () => supabase.from(R1_REVIEW_MARKS).upsert(removedRow, { onConflict: 'round_id', ignoreDuplicates: true }));
    }
    res.json({ review_mark: null });
  } catch (error) {
    next(error);
  }
});
