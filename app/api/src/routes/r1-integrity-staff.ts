/**
 * The staff routes of the integrity watcher (M044 S03; contracts 9.1 to 9.3), mounted under `/api`
 * after recruiter authentication, like the R1 review read:
 *
 *   GET  /interview-rounds/:id/integrity                          viewer+       the round's observations
 *   GET  /interview-rounds/:id/integrity/flags/:flagId/frames/:n  viewer+       one evidence still (300 s)
 *   POST /interview-rounds/:id/integrity/flags/:flagId/review     interviewer+  a decision (append-only)
 *
 * Who may read and decide, what is shown and the kill switch: lib/r1/meet/integrity/staff.ts. NOT on the
 * shared-viewer allow-list (lib/shared-viewer-routes.ts), so a shared viewer gets the uniform 403 before
 * these handlers run. Every answer is `Cache-Control: no-store`. A round the caller cannot read is 404
 * (and the denial is audited as the review read's is); a read failure is 503 `service_unavailable`.
 *
 * AUDIT. The read: `resource.read` (fail-open, as the R1 review read). The still: `recording.download`
 * (fail-open, as recording playback; never the URL or the key). The decision: `resource.create`, awaited
 * after the write (its failure answers 500; the decision is append-only, so a retry adds a row and the
 * latest wins).
 *
 * LOGS: closed words only.
 */
import { Router, type Request, type Response } from 'express';
import { requireRole } from '../lib/rbac.js';
import { auditAccessDenied, recordAudit } from '../lib/audit.js';
import { supabase } from '../lib/supabase.js';
import { createLogger } from '../lib/logger.js';
import { toCanonicalUuid } from '../lib/r1/recording/keys.js';
import { getR1RecordingConfig, type R1RecordingConfig } from '../lib/r1/recording/config.js';
import { getR1RecordingStore } from '../lib/r1/recording/store-factory.js';
import { isUnderPrefix, recordingPrefix } from '../lib/r1/recording/keys.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';
import { R1_INTEGRITY_SETTINGS_INVALID } from '../lib/r1/meet/integrity/rules.js';
import { createR1IntegrityStaffStore } from '../lib/r1/meet/integrity/staff-store.js';
import {
  R1_INTEGRITY_FRAME_TTL_SEC,
  parseR1IntegrityReviewBody,
  r1IntegrityReviewOf,
  r1IntegrityStaffFlag,
  r1IntegrityStillKey,
  readR1IntegrityForStaff,
  type R1IntegrityStaffActor,
  type R1IntegrityStaffStore,
} from '../lib/r1/meet/integrity/staff.js';

const logger = createLogger('r1-integrity');
export const R1_INTEGRITY_STAFF_ERROR = 'r1_integrity_staff_error';

export interface R1IntegrityStaffRouteDeps {
  readonly store?: R1IntegrityStaffStore;
  readonly env?: () => NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly recordingConfig?: () => R1RecordingConfig;
  readonly objectStore?: (config: Extract<R1RecordingConfig, { enabled: true }>) => R1ObjectStore;
}

function actorOf(req: Request): R1IntegrityStaffActor {
  const user = req.authUser!;
  return { id: user.id, appRole: user.appRole, active: user.active };
}

function answer(res: Response, status: number, body: Record<string, unknown>): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
}

export function createR1IntegrityStaffRouter(deps: R1IntegrityStaffRouteDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? createR1IntegrityStaffStore(supabase);
  const env = deps.env ?? ((): NodeJS.ProcessEnv => process.env);
  const now = deps.now ?? ((): number => Date.now());
  const recordingConfig = deps.recordingConfig ?? ((): R1RecordingConfig => getR1RecordingConfig());
  const objectStoreFor = deps.objectStore ?? getR1RecordingStore;
  const onRulesInvalid = (kind: string): void => {
    logger.error('unknown_event', { error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: kind });
  };

  /** 404 for a round the caller cannot read; the denial audited. */
  async function refuse(req: Request, res: Response, kind: 'not_found' | 'forbidden'): Promise<void> {
    if (kind === 'forbidden') await auditAccessDenied(req, 'r1_integrity_access_denied').catch(() => undefined);
    answer(res, 404, { error: 'not_found' });
  }

  function failed(res: Response): void {
    logger.error('unknown_event', { error_category: R1_INTEGRITY_STAFF_ERROR });
    if (!res.headersSent) answer(res, 503, { error: 'service_unavailable' });
  }

  // ── 9.1 the read ─────────────────────────────────────────────────────────
  router.get('/interview-rounds/:id/integrity', requireRole('viewer'), async (req, res) => {
    const roundId = toCanonicalUuid(req.params.id);
    if (!roundId) return answer(res, 400, { error: 'invalid_id' });
    const actor = actorOf(req);
    try {
      const result = await readR1IntegrityForStaff({ store, env: env(), nowMs: now(), onRulesInvalid }, actor, roundId);
      if (result.kind !== 'ok') return refuse(req, res, result.kind);
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'r1_integrity',
          round_id: roundId,
          requested_by: actor.id,
          role: actor.appRole,
          attempts: result.body.attempts.length,
          flags: result.flagCount,
        },
      }).catch(() => undefined);
      return answer(res, 200, result.body as unknown as Record<string, unknown>);
    } catch {
      return failed(res);
    }
  });

  // ── 9.2 one evidence still ───────────────────────────────────────────────
  router.get('/interview-rounds/:id/integrity/flags/:flagId/frames/:n', requireRole('viewer'), async (req, res) => {
    const roundId = toCanonicalUuid(req.params.id);
    const flagId = toCanonicalUuid(req.params.flagId);
    if (!roundId || !flagId) return answer(res, 400, { error: 'invalid_id' });
    const n = /^[1-3]$/.test(req.params.n ?? '') ? Number(req.params.n) : null;
    const actor = actorOf(req);
    try {
      const found = await r1IntegrityStaffFlag({ store, env: env(), onRulesInvalid }, actor, roundId, flagId);
      if (found.kind === 'forbidden') return refuse(req, res, 'forbidden');
      if (found.kind === 'not_found' || n === null) return answer(res, 404, { error: 'not_found' });
      const { flag } = found;
      // Only a still the watcher uploaded and the API verified (0173 evidence_mask bit n).
      if ((flag.evidenceMask & (1 << (n - 1))) === 0) return answer(res, 404, { error: 'not_found' });
      const recording = await store.recording(flag.sessionId);
      if (recording === null || recording.status === 'deleted' || recording.deleteRequested) {
        return answer(res, 404, { error: 'not_found' });
      }
      const config = recordingConfig();
      const prefix = recordingPrefix(flag.roundId, flag.sessionId);
      const key = r1IntegrityStillKey(prefix, flag.id, n);
      if (!config.enabled || recording.bucket !== config.s3.bucket || recording.prefix !== prefix || !isUnderPrefix(key, prefix)) {
        return answer(res, 503, { error: 'storage_unavailable' });
      }
      let url: string;
      try {
        url = await objectStoreFor(config).presignGet(key, R1_INTEGRITY_FRAME_TTL_SEC, { contentType: 'image/jpeg' });
      } catch {
        logger.error('unknown_event', { error_category: R1_INTEGRITY_STAFF_ERROR, error_type: 'still_presign' });
        return answer(res, 503, { error: 'storage_unavailable' });
      }
      // A read event: fail-open, and never the URL or the key in the metadata.
      await recordAudit(req, 'recording.download', 200, {
        metadata: {
          resource: 'r1_integrity_still',
          round_id: roundId,
          session_id: flag.sessionId,
          flag_id: flag.id,
          n,
          ttl_sec: R1_INTEGRITY_FRAME_TTL_SEC,
          requested_by: actor.id,
          role: actor.appRole,
        },
      }).catch(() => undefined);
      return answer(res, 200, { url, expires_in: R1_INTEGRITY_FRAME_TTL_SEC });
    } catch {
      return failed(res);
    }
  });

  // ── 9.3 a decision ───────────────────────────────────────────────────────
  router.post('/interview-rounds/:id/integrity/flags/:flagId/review', requireRole('interviewer'), async (req, res, next) => {
    const roundId = toCanonicalUuid(req.params.id);
    const flagId = toCanonicalUuid(req.params.flagId);
    if (!roundId || !flagId) return answer(res, 400, { error: 'invalid_id' });
    const body = parseR1IntegrityReviewBody(req.body);
    if (!body.ok) return answer(res, 400, { error: 'invalid_request', field: body.field });
    const actor = actorOf(req);
    let saved: { readonly createdAt: string } | 'erased';
    let sessionId: string;
    try {
      const found = await r1IntegrityStaffFlag({ store, env: env(), onRulesInvalid }, actor, roundId, flagId);
      if (found.kind === 'forbidden') return refuse(req, res, 'forbidden');
      if (found.kind === 'not_found') return answer(res, 404, { error: 'not_found' });
      // Deciding is admin, or the interviewer who owns the candidate (never a viewer).
      if (!found.canReview) return refuse(req, res, 'forbidden');
      sessionId = found.flag.sessionId;
      saved = await store.insertReview({
        flagId: found.flag.id,
        sessionId,
        roundId: found.flag.roundId,
        decision: body.decision,
        note: body.note,
        reviewedBy: actor.id,
      });
    } catch {
      return failed(res);
    }
    if (saved === 'erased') return answer(res, 404, { error: 'not_found' });
    try {
      await recordAudit(req, 'resource.create', 200, {
        metadata: { resource: 'r1_integrity_review', round_id: roundId, session_id: sessionId, flag_id: flagId, decision: body.decision },
      });
    } catch (error) {
      return next(error);
    }
    return answer(res, 200, {
      review: r1IntegrityReviewOf(
        { id: '', flagId, decision: body.decision, note: body.note, reviewedBy: actor.id, createdAt: saved.createdAt },
        actor.id,
      ),
    });
  });

  return router;
}

export const r1IntegrityStaffRouter = createR1IntegrityStaffRouter();
