/**
 * routes/hiku-actions.ts — Ask Hiku's confirmation and admin routes (M047 S4, design section 4 and
 * 3.9). NOT MOUNTED in this slice: the routes slice adds one line to app.ts when the branches join:
 *
 *     app.use('/api/hiku', createHikuActionsRouter({ config, store, registry, engine }));
 *
 * (after the global requireAuth, next to the other /api/hiku routes and their rate limiter).
 *
 *   POST /actions/:id/confirm   { preview_hash }   interviewer and up, the card's owner only
 *   POST /actions/:id/decline   {}                 interviewer and up, the card's owner only
 *   POST /admin/clear-halt      { reason }         admin only; clears the automatic halt
 *
 * Gates, in order, before anything is read: HIKU_ENABLED off -> 404 (design 3.9: "404 having read
 * nothing"); no signed-in user -> 403; not on HIKU_PILOT_USER_IDS -> 404; viewer -> 403 (chat needs
 * interviewer or admin, D11 / R2 Q3). Then the body and path are validated (400).
 *
 * Confirm runs lib/hiku/confirm.ts: the single-use decision first (its own committed call), the
 * decision is audited BEFORE anything executes (`resource.update`, fail-closed: no audit row, nothing
 * runs, 503), then the confirm-time checks, the material re-check, the handler with THIS request's
 * own bearer token, the read-back, the result. Replay 409, expired 410, another user's card 404 (never
 * 403: it does not say the card exists). Every decision is audited with
 * metadata { resource: 'hiku_action', action_id, tool, decision } (design 4 step 6); the wrapped
 * route writes its own audit row under the user's id. The existing audit actions are reused; nothing
 * widens the audit constraint.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { recordAudit } from '../lib/audit.js';
import { extractBearerToken, type AuthUser } from '../lib/auth.js';
import { hasRoleAtLeast } from '../lib/rbac.js';
import { createLogger } from '../lib/logger.js';
import { isPilotUser, type HikuConfig } from '../lib/hiku/config.js';
import { confirmAction, declineAction, type HikuActionDeps, type HikuActionUser, type HikuDecisionEvent } from '../lib/hiku/confirm.js';
import type { HikuEngine } from '../lib/hiku/engine.js';
import type { HikuEventBus } from '../lib/hiku/events.js';
import { sanitizeFirstName } from '../lib/hiku/render.js';
import type { HikuStore } from '../lib/hiku/store.js';
import type { HikuToolRegistry } from '../lib/hiku/tools/registry.js';

const log = createLogger('hiku');

export interface HikuActionsRouterDeps {
  /** The Hiku config, or a getter (read per request, so a switch change is seen at click time). */
  config: HikuConfig | (() => HikuConfig);
  store: HikuStore;
  registry: HikuToolRegistry;
  /** Runs the confirmation turn after a decision (design 3.8). */
  engine: Pick<HikuEngine, 'enqueue' | 'runTurn'>;
  events?: HikuEventBus;
  /** The user's first name for the confirmation turn (only the first word reaches the model). */
  firstNameOf?: (user: AuthUser) => string;
  /** Background runner for the confirmation turn (default: fire and forget). */
  runInBackground?: (work: Promise<unknown>) => void;
  clock?: () => number;
}

const actionParamsSchema = z.object({ id: z.string().uuid() }).strict();
const confirmBodySchema = z.object({ preview_hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const declineBodySchema = z.object({}).strict();
const clearHaltBodySchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

function errorBody(type: string, code: string, message: string) {
  return { error: { type, code, message } };
}

const NOT_FOUND = errorBody('not_found', 'not_found', 'Not found');
const FORBIDDEN = { error: { type: 'authorization_error', message: 'Insufficient permissions' } };

/** The email's local part's first word; never an `@` (R23), never a full address. */
function defaultFirstName(user: AuthUser): string {
  const local = typeof user.email === 'string' ? user.email.split('@')[0] ?? '' : '';
  return sanitizeFirstName(local.split(/[._+-]/)[0] ?? '');
}

export function createHikuActionsRouter(deps: HikuActionsRouterDeps): Router {
  const router = Router();
  const configOf = (): HikuConfig => (typeof deps.config === 'function' ? deps.config() : deps.config);

  // The gates (design 3.9, D11): nothing is read before the kill switch and the pilot list.
  const gate = (minRole: 'interviewer' | 'admin') => (req: Request, res: Response, next: NextFunction): void => {
    const config = configOf();
    if (!config.enabled) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    const user = req.authUser;
    if (!user || user.active === false) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    if (!isPilotUser(config, user.id)) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (!hasRoleAtLeast(user.appRole, minRole)) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    next();
  };

  const parse = <T>(schema: z.ZodType<T>, value: unknown, res: Response): T | null => {
    const parsed = schema.safeParse(value ?? {});
    if (parsed.success) return parsed.data;
    res.status(400).json(errorBody('validation_error', 'invalid_request', 'Request validation failed'));
    return null;
  };

  const actionUser = (user: AuthUser): HikuActionUser => ({
    id: user.id,
    role: user.appRole,
    firstName: (deps.firstNameOf ?? defaultFirstName)(user),
  });

  const actionDeps = (onDecision?: (event: HikuDecisionEvent) => Promise<void>): HikuActionDeps => ({
    config: deps.config,
    store: deps.store,
    registry: deps.registry,
    engine: deps.engine,
    events: deps.events,
    clock: deps.clock,
    runInBackground: deps.runInBackground,
    onDecision,
  });

  const auditDecision = (req: Request, event: { actionId: string; tool: string; decision: string }, status: number) =>
    recordAudit(req, 'resource.update', status, {
      metadata: { resource: 'hiku_action', action_id: event.actionId, tool: event.tool, decision: event.decision },
    });

  /** An outcome row after the gated decision row; its failure is logged, never thrown (it already ran). */
  const auditOutcome = async (req: Request, event: { actionId: string; tool: string; decision: string }, status: number) => {
    try {
      await auditDecision(req, event, status);
    } catch {
      log.error('error_unhandled', { error_type: 'hiku_action_outcome_audit_failed' });
    }
  };

  router.post('/actions/:id/confirm', gate('interviewer'), async (req: Request, res: Response, next: NextFunction) => {
    const params = parse(actionParamsSchema, req.params, res);
    if (!params) return;
    const body = parse(confirmBodySchema, req.body, res);
    if (!body) return;
    const user = req.authUser as AuthUser;
    try {
      let tool = '';
      const result = await confirmAction(
        actionDeps(async (event) => {
          tool = event.tool;
          // Fail-closed (resource.update): a throw here stops the execution.
          await auditDecision(req, { actionId: event.actionId, tool: event.tool, decision: event.decision }, 200);
        }),
        { actionId: params.id, user: actionUser(user), previewHash: body.preview_hash, token: extractBearerToken(req.headers.authorization) ?? undefined },
      );
      switch (result.http) {
        case 200:
          await auditOutcome(req, { actionId: result.actionId, tool, decision: result.status }, 200);
          res.status(200).json({
            data: {
              action_id: result.actionId,
              status: result.status,
              code: result.code,
              verification: result.verification ? { status: result.verification.status } : null,
              new_action_id: result.newActionId,
              confirmation_turn_id: result.confirmationTurnId,
            },
          });
          return;
        case 404:
          res.status(404).json(NOT_FOUND);
          return;
        case 409:
          res.status(409).json(errorBody('conflict', result.code, result.code === 'already_decided' ? 'This card was already decided.' : 'This card has changed; reload it.'));
          return;
        case 410:
          res.status(410).json(errorBody('gone', 'expired', 'This card has expired.'));
          return;
        case 503:
          res.status(503).json(errorBody('unavailable', 'audit_unavailable', 'Nothing was done; try again in a minute.'));
          return;
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/actions/:id/decline', gate('interviewer'), async (req: Request, res: Response, next: NextFunction) => {
    const params = parse(actionParamsSchema, req.params, res);
    if (!params) return;
    if (!parse(declineBodySchema, req.body, res)) return;
    const user = req.authUser as AuthUser;
    try {
      const result = await declineAction(actionDeps(), {
        actionId: params.id,
        user: actionUser(user),
        token: extractBearerToken(req.headers.authorization) ?? undefined,
      });
      switch (result.http) {
        case 200: {
          const loaded = await deps.store.getPendingAction(result.actionId);
          await auditOutcome(req, { actionId: result.actionId, tool: loaded?.action.tool ?? '', decision: 'declined' }, 200);
          res.status(200).json({ data: { action_id: result.actionId, status: 'declined', confirmation_turn_id: result.confirmationTurnId } });
          return;
        }
        case 404:
          res.status(404).json(NOT_FOUND);
          return;
        case 409:
          res.status(409).json(errorBody('conflict', 'already_decided', 'This card was already decided.'));
          return;
        case 410:
          res.status(410).json(errorBody('gone', 'expired', 'This card has expired.'));
          return;
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/clear-halt', gate('admin'), async (req: Request, res: Response, next: NextFunction) => {
    const body = parse(clearHaltBodySchema, req.body, res);
    if (!body) return;
    try {
      const before = await deps.store.getRuntimeState();
      // Fail-closed audit BEFORE the change: no audit row, the halt stays.
      await recordAudit(req, 'resource.update', 200, {
        metadata: { resource: 'hiku_runtime', action: 'clear_halt', reason: body.reason, halted: before.halted, previous_reason: before.haltedReason },
      });
      const cleared = await deps.store.clearHalt();
      res.status(200).json({ data: { cleared: cleared.cleared, previous_reason: cleared.previousReason } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
