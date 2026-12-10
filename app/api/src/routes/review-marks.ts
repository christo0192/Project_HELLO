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
 * WHAT CAN BE MARKED. A phone screening that finished: a completed call session that is not an R1
 * attempt. An R1 round that finished, as the R1 queue defines it (completed, or expired or cancelled
 * with a counted attempt). Anything else is 409 `not_reviewable`. An open appeal does not stop a mark:
 * a mark is not a decision.
 *
 * IDEMPOTENT. A second mark keeps the first one's who and when. Undo of nothing answers the same as an
 * undo. An audit row (recordAudit) is written only when the state changed; audit_events is the history.
 * An R1 mark records the round's newest finished attempt, so the review page can tell a mark made
 * before a retake (`r1MarkOf`); marking such a stale mark again replaces it with the new one.
 */
import { Router, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireInterviewer } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';
import { PHONE_REVIEW_MARKS, R1_REVIEW_MARKS, markOf, r1MarkOf, type ReviewMark } from '../lib/review-marks.js';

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

/** The R1 queue's FINISHED (lib/r1/queue.ts): completed, or ended short with a counted attempt. */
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

/** Whose session this is, and is it a phone screening that finished? An R1 attempt never is. */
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
  return { kind: 'ok', candidateId, reviewable: !attempt.data && row.status === 'completed' };
}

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
      .select('session_id, reviewed_at, reviewed_by');
    if (written.error) return unavailable(res);
    const inserted = Array.isArray(written.data) ? markOf(written.data[0] as Row | undefined) : null;
    let mark: ReviewMark | null = inserted;
    if (!mark) {
      const { data: stored, error: readError } = await supabase
        .from(PHONE_REVIEW_MARKS)
        .select('session_id, reviewed_at, reviewed_by')
        .eq('session_id', sessionId)
        .maybeSingle();
      if (readError) return unavailable(res);
      mark = markOf(stored as Row | null);
    }
    if (!mark) return unavailable(res);
    if (inserted) {
      await recordAudit(req, 'resource.update', 200, {
        metadata: { resource: 'phone_review_mark', action: 'mark', session_id: sessionId, candidate_id: target.candidateId },
      });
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
      .select('session_id');
    if (deleteError) return unavailable(res);
    if (Array.isArray(removed) && removed.length > 0) {
      await recordAudit(req, 'resource.delete', 200, {
        metadata: { resource: 'phone_review_mark', action: 'undo', session_id: sessionId, candidate_id: candidateId },
      });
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

reviewMarksRouter.put('/r1/:roundId', requireInterviewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const roundId = toCanonicalUuid(req.params.roundId);
    if (!roundId) return res.status(400).json({ error: 'invalid_id' });
    const actor = req.authUser!;
    const read = await readRound(roundId);
    if (read.kind === 'unavailable') return unavailable(res);
    if (read.kind === 'missing') return missing(res, actor);
    const access = await candidateWritable(read.round.candidate_id as string, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());
    if (!r1RoundFinished(read.round)) return res.status(409).json({ error: 'not_reviewable' });
    const newest = await newestFinishedAttempt(roundId);
    if (!newest.ok) return unavailable(res);

    const written = await supabase
      .from(R1_REVIEW_MARKS)
      .upsert({ round_id: roundId, attempt_session_id: newest.sessionId, reviewed_by: actor.id }, { onConflict: 'round_id', ignoreDuplicates: true })
      .select('round_id, attempt_session_id, reviewed_at, reviewed_by');
    if (written.error) return unavailable(res);
    const insertedRow = Array.isArray(written.data) ? (written.data[0] as Row | undefined) : undefined;
    let stored: Row | null = insertedRow ?? null;
    if (!stored) {
      const read = await supabase
        .from(R1_REVIEW_MARKS)
        .select('round_id, attempt_session_id, reviewed_at, reviewed_by')
        .eq('round_id', roundId)
        .maybeSingle();
      if (read.error) return unavailable(res);
      stored = read.data as Row | null;
    }
    let mark = r1MarkOf(stored, newest.sessionId);
    let replaced = false;
    // A mark made on an older attempt (a retake finished and the clear on re-open did not happen) says
    // nothing about the newest one: this press is the review of it, so it takes the stale mark's place.
    if (mark?.stale && stored) {
      const swap = await supabase
        .from(R1_REVIEW_MARKS)
        .update({ attempt_session_id: newest.sessionId, reviewed_by: actor.id, reviewed_at: new Date().toISOString() })
        .eq('round_id', roundId)
        .eq('attempt_session_id', stored.attempt_session_id as string)
        .select('round_id, attempt_session_id, reviewed_at, reviewed_by');
      if (swap.error) return unavailable(res);
      const swapped = Array.isArray(swap.data) ? (swap.data[0] as Row | undefined) : undefined;
      if (swapped) {
        mark = r1MarkOf(swapped, newest.sessionId);
        replaced = true;
      }
    }
    if (!mark) return unavailable(res);
    if (insertedRow || replaced) {
      await recordAudit(req, 'resource.update', 200, {
        metadata: { resource: 'r1_review_mark', action: 'mark', round_id: roundId, candidate_id: read.round.candidate_id },
      });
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
    const access = await candidateWritable(read.round.candidate_id as string, actor);
    if (access === 'unavailable') return unavailable(res);
    if (access === 'missing') return missing(res, actor);
    if (access === 'forbidden') return res.status(403).json(forbiddenBody());

    const { data: removed, error: deleteError } = await supabase
      .from(R1_REVIEW_MARKS)
      .delete()
      .eq('round_id', roundId)
      .select('round_id');
    if (deleteError) return unavailable(res);
    if (Array.isArray(removed) && removed.length > 0) {
      await recordAudit(req, 'resource.delete', 200, {
        metadata: { resource: 'r1_review_mark', action: 'undo', round_id: roundId, candidate_id: read.round.candidate_id },
      });
    }
    res.json({ review_mark: null });
  } catch (error) {
    next(error);
  }
});
