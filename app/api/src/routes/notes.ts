/**
 * Phase 9 L3 — append-only recruiter notes + candidate status transitions.
 *
 * Invariant 2:
 * - recruiter_notes is append-only (UPDATE/direct DELETE blocked by the
 *   0015 trigger; only INSERT is possible through this API).
 * - Note body is bounded (1..2000 chars, matching the DB CHECK).
 * - Admin and interviewer: any candidate; viewer read-only. The status change alone, which no page calls,
 *   still asks an interviewer to own the candidate.
 * - A note can name a moment (0137): a round, an attempt of it, a time in its
 *   recording. The attempt must be the round's and the round the candidate's.
 *   That answers one way whether the round is missing or someone else's.
 * - Or, with no round, a phone screening (0171): one of the candidate's call
 *   sessions that is not an R1 attempt. An R1 attempt is refused as a phone
 *   note, and a phone session as an R1 note's attempt. A round's notes never
 *   include a phone note (its round is null).
 * - Notes are human words. They are never scored and never reach a scorer, a prompt builder or the
 *   voice worker. Ask Hiku may read them (owner ruling R73: "it can be used by ai"), only through
 *   GET /api/notes with the signed-in user's own session, so with exactly this route's access rule
 *   (candidate.brief), and through its admin-only read views (migration 0201). No other route touches
 *   the table but this one and the scoped Ashby read (notes-stay-human.test.ts).
 * - Candidate status transitions use an explicit allowlist + CAS, write an
 *   audit row (candidate_status_changed), and fail closed while
 *   candidates.decision_use_blocked_at is set. Evidence/assessment fields
 *   are never touched and unknown statuses are never accepted.
 */

import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { mustRead, tryWrite } from '../lib/db-checked.js';
import { isOwnerLimited, requireRole, requireInterviewer } from '../lib/rbac.js';
import { validateBody, validateQuery, validateParams } from '../lib/validation.js';
import { readAllPages, type PageResult } from '../lib/id-batches.js';
import {
  noteCreateSchema,
  noteListQuerySchema,
  candidateStatusUpdateSchema,
  candidateIdParamSchema,
  roundIdParamSchema,
  sessionIdParamSchema,
  CANDIDATE_STATUS_TRANSITIONS,
  NOTE_READ_MAX_PAGES,
  type CandidateStatus,
  type NoteListResponse,
  type NoteResponse,
  type StatusTransitionResponse,
} from '../schemas/notes.js';

export const notesRouter = Router();

const NOTE_COLUMNS = 'id, candidate_id, author_id, note, created_at, round_id, session_id, media_ms';

/**
 * A candidate's notes, one round's of them, or one phone screening's (a session with no round), oldest
 * first and read to the end. On 0015's index.
 */
function readNotes(candidateId: string, scope?: { roundId: string } | { phoneSessionId: string }) {
  return readAllPages<NoteResponse>((from, to) => {
    const query = supabase.from('recruiter_notes').select(NOTE_COLUMNS).eq('candidate_id', candidateId);
    const scoped = scope === undefined
      ? query
      : 'roundId' in scope
        ? query.eq('round_id', scope.roundId)
        : query.eq('session_id', scope.phoneSessionId).is('round_id', null);
    return scoped
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to) as unknown as PageResult;
  }, NOTE_READ_MAX_PAGES);
}

function forbiddenBody(): { error: { type: string; message: string } } {
  return { error: { type: 'authorization_error', message: 'Insufficient permissions' } };
}

/**
 * Existence scope: every staff role reaches every candidate (matches
 * routes/candidates.ts semantics).
 */
async function assertCandidateAccess(
  candidateId: string,
  user: { id: string; appRole: string },
): Promise<'ok' | 'not_found' | 'forbidden'> {
  const data = await mustRead('note_candidate_read_failed', supabase
    .from('candidates')
    .select('owner_id')
    .eq('id', candidateId)
    .maybeSingle());
  if (!data) return 'not_found';
  if (isOwnerLimited(user.appRole) && data.owner_id !== user.id) return 'forbidden';
  return 'ok';
}

/**
 * Is this the candidate's round, and this one of its attempts? Asked by filter, so the database compares
 * the ids and a mismatch looks the same as a round that does not exist. `unavailable`: never guess.
 */
async function noteAnchorState(
  candidateId: string,
  roundId: string,
  sessionId: string | undefined,
): Promise<'ok' | 'invalid' | 'unavailable'> {
  const round = await supabase
    .from('interview_rounds')
    .select('id')
    .eq('id', roundId)
    .eq('candidate_id', candidateId)
    .maybeSingle();
  if (round.error) return 'unavailable';
  if (!round.data) return 'invalid';
  if (sessionId === undefined) return 'ok';

  const attempt = await supabase
    .from('interview_round_attempts')
    .select('session_id')
    .eq('round_id', roundId)
    .eq('session_id', sessionId)
    .maybeSingle();
  if (attempt.error) return 'unavailable';
  return attempt.data ? 'ok' : 'invalid';
}

/**
 * GET /api/notes?candidate_id=&limit= — viewer read only, ownership-scoped. Every note on the candidate,
 * oldest first: a note with no round is read nowhere else, so however many moment notes follow it, it
 * stays on this list. With `limit`, the newest that many, still oldest first.
 */
notesRouter.get(
  '/',
  requireRole('viewer'),
  validateQuery(noteListQuerySchema),
  async (req, res, next) => {
    try {
      const candidateId = req.query.candidate_id as string;
      const scope = await assertCandidateAccess(candidateId, req.authUser!);
      if (scope === 'not_found') return res.status(404).json({ error: 'candidate_not_found' });
      if (scope === 'forbidden') return res.status(403).json(forbiddenBody());

      if (req.query.limit === undefined) {
        const read = await readNotes(candidateId);
        if (!read.ok) return next(new Error('failed to list notes'));
        const every: NoteListResponse = { notes: read.rows };
        return res.json(every);
      }

      const { data, error } = await supabase
        .from('recruiter_notes')
        .select(NOTE_COLUMNS)
        .eq('candidate_id', candidateId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(Number(req.query.limit));
      if (error) return next(new Error('failed to list notes'));

      const body: NoteListResponse = { notes: [...((data ?? []) as NoteResponse[])].reverse() };
      res.json(body);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * GET /api/notes/rounds/:roundId — every note on one round, oldest first. The rule of /api/notes:
 * every staff role, any candidate. A missing round is 404.
 * Read through the candidate and paged, so a long list is never cut short.
 */
notesRouter.get(
  '/rounds/:roundId',
  requireRole('viewer'),
  validateParams(roundIdParamSchema),
  async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = req.authUser!;
      const { data: round, error: roundError } = await supabase
        .from('interview_rounds')
        .select('id, candidate_id')
        .eq('id', req.params.roundId as string)
        .maybeSingle();
      if (roundError) return next(new Error('failed to read the round'));
      if (!round) {
        if (isOwnerLimited(user.appRole)) return res.status(403).json(forbiddenBody());
        return res.status(404).json({ error: 'round_not_found' });
      }

      const scope = await assertCandidateAccess(round.candidate_id, user);
      if (scope === 'not_found') return res.status(404).json({ error: 'round_not_found' });
      if (scope === 'forbidden') return res.status(403).json(forbiddenBody());

      const read = await readNotes(round.candidate_id, { roundId: round.id });
      if (!read.ok) return next(new Error('failed to list notes'));

      const body: NoteListResponse = { notes: read.rows };
      res.json(body);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Is this one of the candidate's phone screenings: their call session, and not an R1 attempt (it names
 * no round, and no round lists it as an attempt)? Asked by filter, so another candidate's session looks
 * the same as one that does not exist. `unavailable`: never guess.
 */
async function phoneSessionState(candidateId: string, sessionId: string): Promise<'ok' | 'invalid' | 'unavailable'> {
  const session = await supabase
    .from('call_sessions')
    .select('id, interview_round_id')
    .eq('id', sessionId)
    .eq('candidate_id', candidateId)
    .maybeSingle();
  if (session.error) return 'unavailable';
  if (!session.data) return 'invalid';
  if ((session.data as { interview_round_id?: unknown }).interview_round_id != null) return 'invalid';
  const attempt = await supabase
    .from('interview_round_attempts')
    .select('session_id')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (attempt.error) return 'unavailable';
  return attempt.data ? 'invalid' : 'ok';
}

/**
 * GET /api/notes/sessions/:sessionId — every note on one phone screening, oldest first (0171). The rule
 * of the round read: every staff role, any candidate, and a missing screening is 404. An R1 attempt is not a phone
 * screening, so it answers as missing. A shared viewer may read it (lib/shared-viewer-routes.ts), as it
 * reads a round's notes.
 */
notesRouter.get(
  '/sessions/:sessionId',
  requireRole('viewer'),
  validateParams(sessionIdParamSchema),
  async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = req.authUser!;
      const sessionId = req.params.sessionId as string;
      const { data: session, error: sessionError } = await supabase
        .from('call_sessions')
        .select('id, candidate_id, interview_round_id')
        .eq('id', sessionId)
        .maybeSingle();
      if (sessionError) return next(new Error('failed to read the session'));
      const row = session as { candidate_id?: unknown; interview_round_id?: unknown } | null;
      if (!row || typeof row.candidate_id !== 'string' || row.interview_round_id != null) {
        if (isOwnerLimited(user.appRole)) return res.status(403).json(forbiddenBody());
        return res.status(404).json({ error: 'session_not_found' });
      }

      const scope = await assertCandidateAccess(row.candidate_id, user);
      if (scope === 'not_found') return res.status(404).json({ error: 'session_not_found' });
      if (scope === 'forbidden') return res.status(403).json(forbiddenBody());

      const read = await readNotes(row.candidate_id, { phoneSessionId: sessionId });
      if (!read.ok) return next(new Error('failed to list notes'));

      const body: NoteListResponse = { notes: read.rows };
      res.json(body);
    } catch (error) {
      next(error);
    }
  },
);

/** POST /api/notes — append-only note (interviewer and above, any candidate). */
notesRouter.post(
  '/',
  requireInterviewer,
  validateBody(noteCreateSchema),
  async (req, res, next) => {
    try {
      const { candidate_id, note, round_id, session_id, media_ms } = req.body;
      const scope = await assertCandidateAccess(candidate_id, req.authUser!);
      if (scope === 'not_found') return res.status(404).json({ error: 'candidate_not_found' });
      if (scope === 'forbidden') return res.status(403).json(forbiddenBody());

      if (round_id !== undefined || session_id !== undefined) {
        const anchor = round_id !== undefined
          ? await noteAnchorState(candidate_id, round_id, session_id)
          : await phoneSessionState(candidate_id, session_id as string);
        if (anchor === 'unavailable') return next(new Error('failed to check the note anchor'));
        if (anchor === 'invalid') return res.status(400).json({ error: 'invalid_note_anchor' });
      }

      const { data: record, error } = await supabase
        .from('recruiter_notes')
        .insert({
          candidate_id,
          author_id: req.authUser!.id,
          note,
          round_id: round_id ?? null,
          session_id: session_id ?? null,
          media_ms: media_ms ?? null,
        })
        .select(NOTE_COLUMNS)
        .single();
      if (error || !record) return next(new Error('failed to add note'));

      res.status(201).json(record as NoteResponse);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * POST /api/notes/:candidateId/status — allowlisted CAS transition.
 * Fails closed while decision_use_blocked_at is set; concurrent changes
 * (CAS miss) → 409; audit row (candidate_status_changed) on success.
 */
notesRouter.post(
  '/:candidateId/status',
  requireInterviewer,
  validateParams(candidateIdParamSchema),
  validateBody(candidateStatusUpdateSchema),
  async (req, res, next) => {
    try {
      const candidateId = req.params.candidateId as string;
      const target = req.body.status as CandidateStatus;
      const user = req.authUser!;

      const candidate = await mustRead('status_candidate_read_failed', supabase
        .from('candidates')
        .select('owner_id, status, decision_use_blocked_at')
        .eq('id', candidateId)
        .maybeSingle());
      if (!candidate) return res.status(404).json({ error: 'candidate_not_found' });
      if (user.appRole === 'interviewer' && candidate.owner_id !== user.id) {
        return res.status(403).json(forbiddenBody());
      }

      // Fail closed while an open appeal blocks decision-use.
      if (candidate.decision_use_blocked_at !== null) {
        return res.status(409).json({ error: 'decision_use_blocked' });
      }

      const from = candidate.status as string;
      const allowed = CANDIDATE_STATUS_TRANSITIONS[from as CandidateStatus];
      if (!allowed || !allowed.includes(target)) {
        return res.status(400).json({ error: 'invalid_status_transition', from, to: target });
      }

      // CAS: transition only when the current status is unchanged.
      const { data: updated, error } = await supabase
        .from('candidates')
        .update({ status: target })
        .eq('id', candidateId)
        .eq('status', from)
        .select('id');
      if (error) return next(new Error('failed to update candidate status'));
      if (!updated || updated.length === 0) {
        return res.status(409).json({ error: 'status_conflict' });
      }

      // Audit (DB-allowlisted action candidate_status_changed; direct insert —
      // the TS AuditEvent union is L2-owned and not extended in this lane).
      // The status is already changed, so a lost audit row is logged, not answered as a failure.
      await tryWrite('status_change_audit', supabase.from('audit_events').insert({
        actor_id: user.id,
        actor_type: 'recruiter',
        action: 'candidate_status_changed',
        target_type: 'candidate',
        target_id: candidateId,
        result: 'success',
        correlation_id: (req as { correlationId?: string | null }).correlationId ?? null,
        metadata: { from_status: from, to_status: target },
      }));

      const body: StatusTransitionResponse = { ok: true, from, to: target };
      res.json(body);
    } catch (error) {
      next(error);
    }
  },
);
