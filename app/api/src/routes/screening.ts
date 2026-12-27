import { Router, type NextFunction, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { logDbError, mustRead, tryWrite } from '../lib/db-checked.js';
import { runClaudeJSON } from '../lib/claude.js';
import { env } from '../lib/env.js';
import {
  buildConversationPrompt,
  buildOpeningMessage,
  formatResumeFacts,
  SCREENING_SYSTEM,
  type ConversationContext,
} from '../lib/prompts.js';
import type { ScreeningQuestion, TranscriptTurn } from '../lib/types.js';
import { runAssessment } from '../services/assessment.js';
import { validateEpochMsAnchor } from '../lib/recording-egress.js';
import { validateBody, validateParams } from '../lib/validation.js';
import {
  startScreeningSchema,
  screeningTurnSchema,
  screeningSessionIdParamSchema,
} from '../schemas/screening.js';
import { createSession, transitionSession, ERR_INSERT_FAILED, ERR_DB_FAILED } from '../lib/session-lifecycle.js';
import { screeningProvenance } from '../lib/model-provenance.js';
import { requireRole, requireRoleOrSharedViewer } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { createMaintenanceMiddleware } from '../lib/maintenance.js';
import {
  extractIdempotencyKey,
  quotaEnforcementEnabled,
  reserveQuota,
  runWithQuotaReservation,
} from '../lib/quota.js';

export const screeningRouter = Router();

// SEC-03: only an admin may start and run a typed screening (no page links to it).
//
// The ONE read below is the phone transcript on the candidate page: admin and interviewer (M056), any
// session. M039: it is also read by a SHARED VIEWER (lib/shared-viewer-routes.ts). Registered before the router-wide admin gate so that
// gate never sees it; `requireRoleOrSharedViewer('interviewer')` refuses a staff viewer exactly as
// before and lets the shared principal through on GET only. Every other screening route stays behind the admin gate below.
screeningRouter.get(
  '/:id',
  requireRoleOrSharedViewer('interviewer'),
  validateParams(screeningSessionIdParamSchema),
  (req, res, next) => {
    void readScreeningSession(req, res, next);
  },
);

screeningRouter.use(requireRole('admin'));

interface BotReply {
  message: string;
  done: boolean;
}

async function loadContext(candidateId: string): Promise<{
  ctxBase: Omit<ConversationContext, 'transcript'>;
  roleId: string | null;
}> {
  const { data: candidate, error } = await supabase
    .from('candidates')
    .select('id,name,role_id,skills,parsed')
    .eq('id', candidateId)
    .single();
  if (error || !candidate) throw new Error(`candidate not found: ${error?.message}`);

  let roleTitle = 'the role';
  let jd: string | null = null;
  let requiredSkills: string[] = [];
  let template: ScreeningQuestion[] = [];
  let interviewerInstructions = '';
  if (candidate.role_id) {
    // A failed read is not "no role": the questions would silently be the general ones.
    const role = await mustRead('screening_role_read_failed', supabase
      .from('roles')
      .select('title,jd,required_skills,screening_template,interviewer_instructions')
      .eq('id', candidate.role_id)
      .single());
    if (role) {
      roleTitle = role.title;
      jd = role.jd;
      requiredSkills = (role.required_skills as string[]) ?? [];
      template = (role.screening_template as ScreeningQuestion[]) ?? [];
      interviewerInstructions = (role.interviewer_instructions as string) ?? '';
    }
  }

  const parsed = (candidate.parsed as any) ?? {};
  return {
    roleId: candidate.role_id,
    ctxBase: {
      company: env.companyName,
      roleTitle,
      jd,
      requiredSkills,
      candidateName: candidate.name,
      candidateSummary: parsed.summary ?? null,
      candidateSkills: (candidate.skills as string[]) ?? [],
      resumeFacts: formatResumeFacts(parsed),
      template,
      interviewerInstructions,
    },
  };
}

/**
 * Pure derivation of a recording-relative offset in seconds.
 *
 * start_offset_sec = max(0, turnMs − egressMs) / 1000
 *
 * Both inputs are validated through validateEpochMsAnchor first (accepts
 * number | string | null, rejects NaN/Infinity/boolean/float/out-of-range).
 * Returns null when either anchor is missing or invalid.
 *
 * The max(0, …) clamp guards against clock skew where the agent clock
 * momentarily precedes the LiveKit server clock (NTP correction).
 * Math.round() produces clean millisecond-precision values.
 */
export function deriveStartOffsetSec(
  turnMs: unknown,
  egressMs: unknown,
): number | null {
  const turn = validateEpochMsAnchor(turnMs);
  const egress = validateEpochMsAnchor(egressMs);
  if (turn === null || egress === null) return null;
  return Math.round(Math.max(0, turn - egress)) / 1000;
}

const TURN_COLUMNS = 'speaker,text,turn_started_at_ms,is_gate';
const R1_TURN_COLUMNS = 'turn_ended_at_ms,ai_voice,ai_played_ms';

/**
 * The 0136 facts a turn row holds. A key is present only when the row stores a
 * valid value, so a phone or older R1 turn keeps its exact old shape and a
 * reader can tell "not known" by absence.
 */
function r1TurnFacts(
  row: Record<string, unknown>,
): Pick<TranscriptTurn, 'ended_at_ms' | 'ai_voice' | 'ai_played_ms'> {
  const facts: Pick<TranscriptTurn, 'ended_at_ms' | 'ai_voice' | 'ai_played_ms'> = {};
  const endedAtMs = validateEpochMsAnchor(row.turn_ended_at_ms);
  if (endedAtMs !== null) facts.ended_at_ms = endedAtMs;
  if (row.ai_voice === 'interviewer' || row.ai_voice === 'learner') facts.ai_voice = row.ai_voice;
  if (Number.isSafeInteger(row.ai_played_ms) && (row.ai_played_ms as number) >= 0) {
    facts.ai_played_ms = row.ai_played_ms as number;
  }
  return facts;
}

/**
 * Fetch transcript turns with start_offset_sec derived from the two
 * absolute epoch-ms anchors when both are present.
 *
 * start_offset_sec = max(0, turn_started_at_ms − recording_egress_started_at_ms) / 1000
 *
 * Returns the existing {speaker, text} shape plus the new nullable
 * start_offset_sec field. Legacy rows (NULL turn_started_at_ms), simulation
 * sessions (NULL recording_egress_started_at_ms), and non-egress fallback
 * recordings all produce start_offset_sec = null.
 *
 * The max(0, …) clamp guards against clock skew where the agent clock
 * momentarily precedes the LiveKit server clock (NTP correction).
 *
 * M013 S02 (T08a): `withTurnStart` adds `started_at_ms`, the turn's own
 * validated epoch-ms start (worker clock), so the Review tab can place each
 * turn on the right LEG's recording (`recording_started_at_ms`). A worker
 * in-band phone session has no session-level egress anchor, so its
 * `start_offset_sec` is always null; without the absolute start no phone
 * turn could seek. Only the read route asks for it: the simulation `/turn`
 * path feeds this array to the model and keeps the exact old shape.
 *
 * 0136: the read route also gets the R1 facts (`r1TurnFacts`) under the same
 * flag, so the `/turn` path neither reads them nor passes them on.
 *
 * Throws when the turns cannot be read. A failure must never look like a
 * session with no turns: the read route would show an empty transcript, and
 * `/turn` would number the next turn from zero.
 */
async function getTranscript(
  sessionId: string,
  { withTurnStart = false }: { withTurnStart?: boolean } = {},
): Promise<TranscriptTurn[]> {
  const columns = withTurnStart ? `${TURN_COLUMNS},${R1_TURN_COLUMNS}` : TURN_COLUMNS;
  const [turnsResult, sessionResult] = await Promise.all([
    supabase
      .from('transcript_turns')
      // 0067: the recruiter transcript INCLUDES the pre-consent (gate) turns —
      // it selects all rows and additionally reads `is_gate` so the UI can tag
      // them later. This is deliberately the mirror of the scorer, which
      // EXCLUDES `is_gate = true`. Additive only; no filter is applied here.
      .select(columns)
      .eq('session_id', sessionId)
      .order('turn_index', { ascending: true }),
    supabase
      .from('call_sessions')
      .select('recording_egress_started_at_ms')
      .eq('id', sessionId)
      .maybeSingle(),
  ]);

  if (turnsResult.error) throw new Error('ERR_TRANSCRIPT_READ_FAILED');
  // Without the anchor the turns only lose their place on the recording; the transcript is still right.
  if (sessionResult.error) logDbError('warn', 'transcript_anchor_read_failed', sessionResult.error);
  // Cast: the client's select parser cannot type a column list chosen at run time.
  const turns = (turnsResult.data ?? []) as unknown as Record<string, unknown>[];
  const egressStartMs = validateEpochMsAnchor(
    sessionResult.data?.recording_egress_started_at_ms ?? null,
  );

  return turns.map((t) => {
    const start_offset_sec = deriveStartOffsetSec(
      t.turn_started_at_ms,
      egressStartMs,
    );
    const turn: TranscriptTurn = {
      speaker: t.speaker as 'bot' | 'candidate',
      text: t.text as string,
      start_offset_sec,
      // 0067: additive flag so the UI could distinguish the pre-consent gate
      // turns from the scored assessment turns. Absent/legacy rows read false.
      is_gate: t.is_gate === true,
    };
    if (withTurnStart) {
      turn.started_at_ms = validateEpochMsAnchor(t.turn_started_at_ms);
      Object.assign(turn, r1TurnFacts(t));
    }
    return turn;
  });
}

/** Insert a transcript turn. Throws on Supabase error. */
async function appendTurn(
  sessionId: string,
  index: number,
  speaker: 'bot' | 'candidate',
  text: string,
): Promise<void> {
  const { error } = await supabase
    .from('transcript_turns')
    .insert({ session_id: sessionId, turn_index: index, speaker, text });
  if (error) throw new Error('ERR_TRANSCRIPT_INSERT_FAILED');
}

// POST /api/screening/start  { candidate_id }
// Phase 9 L2 (invariant 10/11): gated by the fail-closed maintenance guard
// for NEW work, and — when quota enforcement is configured (at least one
// enabled quota_policy) — requires a bounded Idempotency-Key header,
// reserves a slot BEFORE session creation, commits the reservation after
// success, and releases it on any failure (compensation). When no quota
// policy is enabled (the default), legacy start behavior is preserved and
// no reservation is made. Active-turn/finalization behavior is untouched.
screeningRouter.post(
  '/start',
  validateBody(startScreeningSchema),
  createMaintenanceMiddleware({ allowAdmin: true }),
  async (req, res, next) => {
    try {
      const candidateId = req.body?.candidate_id as string;
      if (!candidateId) return res.status(400).json({ error: 'candidate_id is required' });

      // ── Maintenance guard already ran (fail-closed on DB read). Now check
      // whether quota enforcement is configured (policies disabled by default).
      const enforcement = await quotaEnforcementEnabled();
      if (!enforcement.ok) {
        // DB read failure → fail closed for new work.
        return res.status(503).json({ error: 'service_unavailable' });
      }

      // Legacy (quota-unconfigured) path: unchanged start behavior.
      const run = async (): Promise<void> => {
        const { ctxBase, roleId } = await loadContext(candidateId);

        // REL-07: create in `created` state. LLM-06 records the configured
        // design-intent model for this API-owned simulation inference path.
        // SEC-03: screening sessions are admin-only (cannot be safely scoped by owner_id).
        const { data: session, error: insertErr } = await createSession({
          candidate_id: candidateId,
          role_id: roleId,
          mode: 'simulation',
          provenance: screeningProvenance(env.deepseekModel),
        });
        if (insertErr || !session) throw new Error(ERR_INSERT_FAILED);

        const opening = buildOpeningMessage({
          candidateName: ctxBase.candidateName,
          roleTitle: ctxBase.roleTitle,
          company: env.companyName,
        });

        // Write opening turn; on failure, attempt to terminate the row.
        // appendTurn throws on Supabase error now (detected via {error}).
        try {
          await appendTurn(session.id, 0, 'bot', opening);
        } catch {
          const termResult = await transitionSession(
            session.id, 'created', 'failed', 'worker_crash',
          );
          if (!termResult.ok && !termResult.conflict) {
            throw new Error('opening turn failed and session could not be terminated — reconciliation required');
          }
          throw new Error('opening turn insert failed');
        }

        // Candidate status is best-effort: a failure is logged, the screening goes on.
        {
          await tryWrite('screening_status_mark', supabase
            .from('candidates')
            .update({ status: 'screening' })
            .eq('id', candidateId)); // Non-critical; documented in runbook as best-effort.
        }

        // CAS: created → in_progress
        const tr = await transitionSession(session.id, 'created', 'in_progress');
        if (!tr.ok) {
          throw new Error('session transition conflict: could not activate session');
        }

        res.status(201).json({ session_id: session.id, message: opening, done: false });
      };

      if (!enforcement.enabled) {
        await run();
        return;
      }

      // ── Quota enforcement: bounded Idempotency-Key required, reserve
      // before create, commit after success, release on failure. Never
      // double-reserves: a repeated key returns the SAME stable reservation.
      const key = extractIdempotencyKey(req);
      if (!key) {
        return res.status(400).json({
          error: { type: 'validation_error', message: 'Idempotency-Key header is required' },
        });
      }

      const reservation = await reserveQuota({
        requesterId: req.authUser!.id,
        mode: 'simulation',
        idempotencyKey: key,
      });

      if (reservation.status === 'rpc_error') {
        return res.status(503).json({ error: 'quota_service_error' });
      }
      if (reservation.status === 'no_policy') {
        return res.status(503).json({ error: 'quota_not_configured' });
      }
      if (reservation.status === 'quota_exceeded') {
        return res.status(409).json({
          error: 'quota_exceeded',
          remaining_sessions: reservation.remainingSessions,
          remaining_cost_units: reservation.remainingCostUnits,
        });
      }
      if (reservation.status === 'duplicate') {
        // Truthful retry semantics: existing-session response is NOT
        // implemented (residual documented) — a repeated key returns a
        // stable conflict and never double-reserves.
        if (reservation.reservationStatus === 'committed') {
          return res.status(409).json({ error: 'idempotency_replay' });
        }
        if (reservation.reservationStatus === 'reserved') {
          return res.status(409).json({ error: 'request_in_flight' });
        }
        return res.status(409).json({ error: 'idempotency_key_exhausted' });
      }

      // reservation.status === 'ok' — proceed, commit after success, release
      // on failure (compensates failed session creation).
      const outcome = await runWithQuotaReservation(reservation, run);
      if (outcome.handled) return; // response already sent by run()
    } catch (error) {
      next(error);
    }
  },
);

// POST /api/screening/:id/turn  { text }
screeningRouter.post(
  '/:id/turn',
  validateParams(screeningSessionIdParamSchema),
  validateBody(screeningTurnSchema),
  async (req, res, next) => {
    try {
      const sessionId = req.params.id;
      const text = (req.body?.text as string)?.trim();
      if (!text) return res.status(400).json({ error: 'text is required' });

      const { data: session, error: sErr } = await supabase
        .from('call_sessions')
        .select('id,candidate_id,status')
        .eq('id', sessionId)
        .single();
      if (sErr || !session) return res.status(404).json({ error: 'session not found' });
      if (session.status !== 'in_progress')
        return res.status(409).json({ error: 'session already completed' });

      const { ctxBase } = await loadContext(session.candidate_id);
      const transcript = await getTranscript(sessionId);

      await appendTurn(sessionId, transcript.length, 'candidate', text);
      transcript.push({ speaker: 'candidate', text });

      const reply = await runClaudeJSON<BotReply>(
        buildConversationPrompt({ ...ctxBase, transcript }),
        { system: SCREENING_SYSTEM },
      );
      await appendTurn(sessionId, transcript.length, 'bot', reply.message);

      let assessment = null;
      let scoringStatus: 'pending' | 'done' | 'error' = reply.done ? 'pending' : 'done';

      if (reply.done) {
        // REL-07: CAS to completed FIRST (ownership), THEN assess.
        // Only the CAS winner triggers assessment.
        // Assessment failure does NOT rewrite completed → failed.
        // Instead, scoringStatus='error' is returned so the caller knows
        // the session completed but scoring needs retry.
        const tr = await transitionSession(
          session.id, 'in_progress', 'completed', 'conversation_complete',
        );

        if (tr.ok) {
          // This caller won the CAS — owns post-session work.
          try {
            assessment = await runAssessment(sessionId);
            scoringStatus = 'done';
          } catch {
            scoringStatus = 'error';
            assessment = null;
          }
        } else if (tr.conflict) {
          // Another writer already completed this session.
          // Fetch the current terminal state to verify what happened.
          const { data: curSession, error: curSessionErr } = await supabase
            .from('call_sessions')
            .select('status')
            .eq('id', sessionId)
            .single();
          if (curSessionErr || (curSession && curSession.status !== 'completed')) {
            // Another terminal state (failed/cancelled/expired) — not completed; or not known, and
            // then no score is promised either.
            scoringStatus = 'error';
            assessment = null;
          } else {
            // Already completed by another writer — safe.
            scoringStatus = 'pending';
            assessment = null;
          }
        } else {
          // CAS returned ERROR or DISABLED — must not return HTTP 200 with done:true.
          // The session may be in an unknown state; fail closed.
          return next(new Error('ERR_DB_FAILED — session transition failed'));
        }
      }

      res.json({ message: reply.message, done: reply.done, assessment, scoringStatus });
    } catch (error) {
      next(error);
    }
  },
);

// GET /api/screening/:id  -> session + transcript + assessment. Registered at the top of this file
// (before the router-wide admin gate), see the M039 note there.
async function readScreeningSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const sessionId = req.params.id;
    const { data: session, error } = await supabase
      .from('call_sessions')
      .select('*')
      .eq('id', sessionId)
      .single();
    if (error) {
      res.status(404).json({ error: 'Screening session not found' });
      return;
    }
    const transcript = await getTranscript(sessionId, { withTurnStart: true });
    // A failed read must not show as "this call has no scorecard".
    const assessment = await mustRead('session_assessment_read_failed', supabase
      .from('assessments')
      .select('*')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle());
    res.json({ session, transcript, assessment });
  } catch (error) {
    next(error);
  }
}
