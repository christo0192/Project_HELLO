/**
 * M039: the shared candidate scorecard view, the ONLY routes a shared viewer
 * may call (lib/shared-viewer.ts says who that is).
 *
 *   GET /api/shared/me                          → { principal: 'shared_viewer' } (503 for a staff login)
 *   GET /api/shared/candidates/:id              → the candidate's two scorecards
 *   GET /api/shared/interview-rounds/:roundId   → the same answer, for the round's candidate (D2)
 *
 * MOUNTED before the staff `requireAuth` (app.ts), like the webhook routers. The
 * shared viewer middleware sits on these three routes only, never on the prefix:
 * any other method (HEAD included) or path under /api/shared falls through to
 * the staff authentication, which refuses a shared viewer exactly as today. The
 * router never sets `req.authUser`.
 *
 * Per route, in order: GET only → `Cache-Control: no-store` → the shared viewer
 * (401/403, "switched off" looks like "denied") → 30 requests a minute per
 * viewer (429, the limiter's body).
 *
 * A candidate answer, in order:
 *   1. the id is a canonical UUID, the candidate (or the round, then its
 *      candidate) exists and the round is no staff dry run, else 404
 *      `{"error":"not_found"}` (one body for malformed and unknown);
 *   2. the daily cap: at most `shared_view_settings.daily_candidate_cap`
 *      DISTINCT candidates per viewer per rolling 24 h; re-opening one already
 *      counted is allowed. Over it: 429 `{"error":"shared_view_daily_limit"}`
 *      before any scorecard is read;
 *   3. the reads (explicit columns only, never an assessment's whole `raw`,
 *      which holds the model's runs) and the projection (lib/shared-projection.ts);
 *      R1 through `readR1RoundAssessment` (lib/r1/review.ts): the round's deciding
 *      assessment under the staff review's own rules (shown verdict, withdrawal,
 *      appeal), with none of the review's transcript, log or recording reads;
 *   4. one audit row (`resource.read`, user role `shared_viewer`, metadata
 *      `{resource:'shared_scorecard', candidate_id, via}`: exactly one `_id`
 *      key, the candidate's, which the sink takes as the target), written
 *      BEFORE the answer is sent;
 *   5. the answer.
 * Fail closed (M10): a failed required read, cap read or audit write is 503
 * `{"error":"service_unavailable"}` with no scorecard data. Only the role title
 * may degrade to null.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { getAuditSink, minimizeIp, type AuditSink } from '../lib/audit.js';
import { consumeToken } from '../lib/rate-limit.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';
import { readR1RoundAssessment, STAFF_LOCALE } from '../lib/r1/review.js';
import type { R1DbClient } from '../services/r1-assessment.js';
import { createRequireSharedViewer, type SharedViewerDeps } from '../lib/shared-viewer.js';
import { projectSharedCandidate, type SharedR1RoundInput } from '../lib/shared-projection.js';

export interface SharedViewDeps extends SharedViewerDeps {
  /** Service-role client (tests inject a double). Defaults to the app's client. */
  db?: R1DbClient;
  /** Clock in epoch ms (tests). */
  now?: () => number;
  /** Audit sink for successful views (tests). Defaults to the app's sink. */
  auditSink?: AuditSink;
}

/** D9: requests per viewer per window on /api/shared/*. */
export const SHARED_VIEW_RATE_LIMIT = Object.freeze({ limit: 30, windowSec: 60, maxKeys: 100_000 });

const DAY_MS = 24 * 60 * 60 * 1000;

const CANDIDATE_COLUMNS = 'id,name,role_id,decision_use_blocked_at';
const SESSION_COLUMNS = 'id,interview_round_id';
const ASSESSMENT_COLUMNS =
  'id,session_id,source,created_at,schema_version,recommendation,overall_score,score_scale_max,'
  + 'weighted_score_5,scoring_status,evidence_grade,evidence_reason,partial,metric_results,'
  + 'raw_recommendation:raw->>recommendation,raw_r1:raw->r1,'
  + 'english,tone,communication,motivation,role_fit';
const ROUND_COLUMNS = 'id,status,channel,consent_locale,created_at,assessment_id';

type Row = Record<string, unknown>;

const NOT_FOUND = { error: 'not_found' } as const;
const UNAVAILABLE = { error: 'service_unavailable' } as const;
const DAILY_LIMIT = { error: 'shared_view_daily_limit' } as const;

/** Thrown inside a read: the whole answer is a 503. */
class Unavailable extends Error {}

function rows(read: { data?: unknown; error?: unknown }): Row[] {
  if (read.error) throw new Unavailable();
  return Array.isArray(read.data) ? (read.data as Row[]) : [];
}

/** An assessment read with `raw`'s two needed parts by JSON path, with them put back under `raw`. */
function withRawParts(row: Row): Row {
  if ('raw' in row || !('raw_r1' in row || 'raw_recommendation' in row)) return row;
  return { ...row, raw: { r1: row.raw_r1, recommendation: row.raw_recommendation } };
}

export function createSharedViewRouter(deps: SharedViewDeps = {}): Router {
  const db: R1DbClient = deps.db ?? (supabase as unknown as R1DbClient);
  const now = deps.now ?? Date.now;
  const auditSink = (): AuditSink => deps.auditSink ?? getAuditSink();
  const router = Router();

  // HEAD and every other method leave this router (and meet the staff auth).
  const getOnly = (req: Request, _res: Response, next: NextFunction): void => {
    if (req.method === 'GET') next();
    else next('route');
  };
  const noStore = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const requireSharedViewer = createRequireSharedViewer({
    getUser: deps.getUser,
    resolveShared: deps.resolveShared,
    db,
  });
  const perViewerLimit = (req: Request, res: Response, next: NextFunction): void => {
    const result = consumeToken(`shared:user:${req.sharedViewer!.id}`, SHARED_VIEW_RATE_LIMIT, now());
    res.setHeader('X-RateLimit-Limit', SHARED_VIEW_RATE_LIMIT.limit);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, result.remaining));
    if (!result.allowed) {
      const retryAfter = Math.ceil(result.retryAfterSec);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          type: 'rate_limit_exceeded',
          message: 'Too many requests. Please try again later.',
          retry_after_seconds: retryAfter,
        },
      });
      return;
    }
    next();
  };
  const guard = [getOnly, noStore, requireSharedViewer, perViewerLimit];

  /** `ok`, `limit` (over the cap and not already counted), or `unavailable`. */
  async function dailyCap(viewerId: string, candidateId: string): Promise<'ok' | 'limit' | 'unavailable'> {
    const settings = await db.from('shared_view_settings').select('daily_candidate_cap').eq('singleton', true).maybeSingle();
    const cap = settings.error ? null : Number((settings.data as Row | null)?.daily_candidate_cap);
    if (cap === null || !Number.isInteger(cap) || cap < 1) return 'unavailable';
    const since = new Date(now() - DAY_MS).toISOString();
    const counted = await db.rpc('shared_view_distinct_candidates', { p_user_id: viewerId, p_since: since });
    const count = counted.error ? null : Number(counted.data);
    if (count === null || !Number.isInteger(count) || count < 0) return 'unavailable';
    if (count < cap) return 'ok';
    // At the cap: a candidate this viewer already opened in the window does not count again.
    const seen = await db.from('audit_events').select('id')
      .eq('actor_id', viewerId).eq('action', 'resource_read').eq('target_type', 'shared_scorecard')
      .eq('target_id', candidateId).gte('created_at', since).limit(1);
    if (seen.error) return 'unavailable';
    return Array.isArray(seen.data) && seen.data.length > 0 ? 'ok' : 'limit';
  }

  /** The role title, optional: null on any failure. */
  async function roleTitle(roleId: unknown): Promise<string | null> {
    if (typeof roleId !== 'string' || roleId === '') return null;
    try {
      const read = await db.from('roles').select('title').eq('id', roleId).maybeSingle();
      const title = read.error ? null : (read.data as Row | null)?.title;
      return typeof title === 'string' && title !== '' ? title : null;
    } catch {
      return null;
    }
  }

  /** One candidate's answer (steps 1-5 of the header, from the candidate read on). */
  async function answer(req: Request, res: Response, candidateId: string, via: 'candidate' | 'interview_round'): Promise<void> {
    const viewer = req.sharedViewer!;
    const candidateRead = await db.from('candidates').select(CANDIDATE_COLUMNS).eq('id', candidateId).maybeSingle();
    if (candidateRead.error) { res.status(503).json(UNAVAILABLE); return; }
    const candidate = candidateRead.data as Row | null;
    const storedId = toCanonicalUuid(candidate?.id);
    if (!candidate || !storedId) { res.status(404).json(NOT_FOUND); return; }

    const cap = await dailyCap(viewer.id, storedId);
    if (cap === 'unavailable') { res.status(503).json(UNAVAILABLE); return; }
    if (cap === 'limit') { res.status(429).json(DAILY_LIMIT); return; }

    const withheld = candidate.decision_use_blocked_at !== null && candidate.decision_use_blocked_at !== undefined;
    const [title, sessionsRead, assessmentsRead, roundsRead] = await Promise.all([
      roleTitle(candidate.role_id),
      withheld ? { data: [], error: null } : db.from('call_sessions').select(SESSION_COLUMNS).eq('candidate_id', storedId),
      withheld
        ? { data: [], error: null }
        : db.from('assessments').select(ASSESSMENT_COLUMNS).eq('candidate_id', storedId).order('created_at', { ascending: false }),
      db.from('interview_rounds').select(ROUND_COLUMNS).eq('candidate_id', storedId).order('created_at', { ascending: false }),
    ]);
    const sessions = rows(sessionsRead);
    const assessments = rows(assessmentsRead).map(withRawParts);
    const roundRows = rows(roundsRead).filter((round) => round.consent_locale !== STAFF_LOCALE);

    // R1: each round's deciding assessment, under the staff review's own rules. It goes through the
    // projection's allowlist and nothing else of it leaves.
    const rounds: SharedR1RoundInput[] = await Promise.all(roundRows.map(async (round): Promise<SharedR1RoundInput> => {
      if (withheld) return { round, assessment: null };
      if (!toCanonicalUuid(round.id)) throw new Unavailable();
      const decided = await readR1RoundAssessment(db, { id: String(round.id), assessment_id: round.assessment_id }, withheld);
      if (!decided.ok) throw new Unavailable();
      return { round, assessment: decided.assessment };
    }));

    const view = projectSharedCandidate({ candidate, roleTitle: title, sessions, assessments, rounds });

    // Audit BEFORE the answer, fail closed.
    try {
      await auditSink()({
        event: 'resource.read',
        correlationId: (req as unknown as { correlationId?: string }).correlationId ?? null,
        userId: viewer.id,
        userRole: 'shared_viewer',
        method: req.method,
        path: `${req.baseUrl ?? ''}${req.path ?? ''}`,
        statusCode: 200,
        metadata: { resource: 'shared_scorecard', candidate_id: storedId, via },
        timestamp: new Date(now()).toISOString(),
        sourceIp: minimizeIp(req.ip ?? req.socket?.remoteAddress),
      });
    } catch {
      res.status(503).json(UNAVAILABLE);
      return;
    }
    res.json(view);
  }

  /** Every handler ends in an answer: a throw is a 503, never a partial body. */
  const safely = (handler: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response): void => {
      handler(req, res).catch(() => {
        if (!res.headersSent) res.status(503).json(UNAVAILABLE);
      });
    };

  // A staff login (an active allowlist entry linked to it) is never told it is a shared viewer: the
  // web only asks after /api/me said 403, so that answer was wrong or stale, and a 503 makes the web
  // retry its role check instead of showing a staff member the shared-only shell.
  router.get('/me', ...guard, (req: Request, res: Response) => {
    if (req.sharedViewer!.hasRole) { res.status(503).json(UNAVAILABLE); return; }
    res.json({ principal: 'shared_viewer' });
  });

  router.get('/candidates/:id', ...guard, safely(async (req, res) => {
    const candidateId = toCanonicalUuid(req.params.id);
    if (!candidateId) { res.status(404).json(NOT_FOUND); return; }
    await answer(req, res, candidateId, 'candidate');
  }));

  router.get('/interview-rounds/:roundId', ...guard, safely(async (req, res) => {
    const roundId = toCanonicalUuid(req.params.roundId);
    if (!roundId) { res.status(404).json(NOT_FOUND); return; }
    const roundRead = await db.from('interview_rounds').select('id,candidate_id,consent_locale').eq('id', roundId).maybeSingle();
    if (roundRead.error) { res.status(503).json(UNAVAILABLE); return; }
    const round = roundRead.data as Row | null;
    // A staff dry run is never shown (D10): it reads as an unknown round.
    if (!round || round.consent_locale === STAFF_LOCALE) { res.status(404).json(NOT_FOUND); return; }
    const candidateId = toCanonicalUuid(round.candidate_id);
    if (!candidateId) { res.status(404).json(NOT_FOUND); return; }
    await answer(req, res, candidateId, 'interview_round');
  }));

  return router;
}
