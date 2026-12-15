/**
 * routes/hiku-actions.ts — Ask Hiku's confirmation and admin routes (M047 S4, design section 4 and
 * 3.9). Mounted by createApp under /api/hiku ONLY when the Hiku runtime exists, next to
 * routes/hiku.ts, after the global sign-in check, the shared-viewer choke point and the viewer
 * read-only guard, with its own rate limiters in the limiter section (app.ts).
 *
 *   POST /actions/:id/confirm   { preview_hash }   the card's owner
 *   POST /actions/:id/decline   {}                 the card's owner
 *   POST /admin/clear-halt      { reason }         admin
 *
 * Confirm answers 200 with status executed | failed | superseded | unknown. `unknown` (code
 * outcome_unknown, review M1) means the action may or may not have happened: it stays confirmed and
 * is settled later by read-back only; the answer carries the fixed sentence in `message`.
 *
 * Access is exactly routes/hiku.ts's: nothing is read for a user Hiku is not visible to (not
 * interviewer or admin, not in HIKU_PILOT_USER_IDS, a shared viewer): the same 404
 * `{ error: { code: 'not_found' } }` as a missing path. Another user's card, an unknown card and a
 * malformed id answer that same 404; so does clear-halt for anyone but an admin. (A viewer's POST
 * never reaches this router: the global viewer read-only guard answers it first, as for every other
 * /api/hiku POST.) Errors are `{ error: { code, message? } }`, the message being server wording.
 *
 * Confirm runs lib/hiku/confirm.ts: the single-use decision first (its own committed call), the
 * decision audited BEFORE anything executes (`resource.update`, fail-closed: no audit row, nothing
 * runs, 503), the confirm-time checks, the material re-check, then the handler, the read-back and the
 * result. The confirming request's bearer token reaches the tools only through the runtime's route
 * client (`openTurn` under a fresh session key for this one execution, `closeTurn` in finally), and
 * the confirmation turn runs on THIS machine through `rt.startTurn` with its own session: everything
 * it needs is in the database plus this request, so it does not matter which machine ran the turn
 * that proposed the card. Every decision is audited with metadata
 * { resource: 'hiku_action', action_id, tool, decision } (design 4 step 6); the wrapped route writes
 * its own audit row under the user's id. Existing audit actions only.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { recordAudit } from '../lib/audit.js';
import { extractBearerToken, type AuthUser } from '../lib/auth.js';
import { createLogger } from '../lib/logger.js';
import { firstNameFromEmail } from '../lib/hiku/access.js';
import { confirmAction, declineAction, type HikuActionDeps, type HikuActionUser, type HikuDecisionEvent } from '../lib/hiku/confirm.js';
import type { HikuTurnSession } from '../lib/hiku/route-client.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { HIKU_GUARD_TEXT } from '../lib/hiku/messages.js';
import { progressForModel } from '../lib/hiku/progress.js';
import { progressFor } from './hiku.js';

const log = createLogger('hiku');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const confirmBodySchema = z.object({ preview_hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const declineBodySchema = z.object({}).strict();
const clearHaltBodySchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

/** Server wording for the refusals a person reads (no model text). */
export const HIKU_ACTION_TEXT = Object.freeze({
  alreadyDecided: 'This card was already decided.',
  hashMismatch: 'This card has changed; reload it.',
  expired: 'This card has expired.',
  auditUnavailable: 'Nothing was done; try again in a minute.',
});

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string, message?: string): void {
  res.status(status).json({ error: message ? { code, message } : { code } });
}

function serverError(res: Response): void {
  if (!res.headersSent) fail(res, 500, 'hiku_error');
}

export interface HikuActionsRouterOptions {
  /** Where the background confirmation turn goes (tests collect it; default: fire and forget). */
  runInBackground?: (work: Promise<unknown>) => void;
}

export function createHikuActionsRouter(rt: HikuRuntimeHandle, options: HikuActionsRouterOptions = {}): Router {
  const router = Router();

  // The same visibility gate as routes/hiku.ts: nothing below reads anything for anyone else.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  const actionUser = (user: AuthUser): HikuActionUser => ({ id: user.id, role: user.appRole, firstName: firstNameFromEmail(user.email), email: user.email ?? null });

  /** The request's own session for the route client: held for one execution or one turn only. */
  const sessionOf = (req: Request): HikuTurnSession => ({
    token: extractBearerToken(req.headers.authorization) ?? '',
    userId: req.authUser!.id,
    clientIp: req.ip ?? null,
  });

  const depsFor = (onDecision?: (event: HikuDecisionEvent) => Promise<void>): HikuActionDeps => ({
    config: rt.config,
    store: rt.store,
    registry: rt.registry,
    engine: rt.engine,
    events: rt.events,
    clock: rt.clock,
    sessions: rt.routes,
    runInBackground: options.runInBackground,
    onDecision,
    // R71: every confirmed live action is written to the change log, by account.
    changeLog: rt.changeLog,
    // S10 review S5: the halt of all calling went on although its decision audit failed (counted, no ids).
    log: (event, fields) => {
      if (event === 'decision_audit_failed') log.warn('unknown_event', { error_category: 'hiku_decision_audit_failed', error_type: fields.code ?? 'tool' });
      // R45 / R65: a throw once the action may have run (or the decision was committed); its code only.
      if (event === 'after_run_error') log.warn('unknown_event', { error_category: 'hiku_action_after_run_error', error_type: fields.code ?? 'error' });
    },
    startTurn: async (input) => {
      const conversation = await rt.chats.getConversation(input.conversationId);
      await rt.startTurn({
        turnId: input.turnId,
        conversationId: input.conversationId,
        user: input.user,
        session: input.session ?? { token: '', userId: input.user.id, clientIp: null },
        // S6: the same database-computed progress as a message turn (never fails: unknown on a read error).
        progress: conversation ? progressForModel(await progressFor(rt, conversation)) : null,
        chatKind: conversation?.kind,
        initialResults: input.initialResults,
        closingNotice: input.closingNotice,
      });
    },
  });

  const audit = (req: Request, event: { actionId: string; tool: string; decision: string }) =>
    recordAudit(req, 'resource.update', 200, {
      metadata: { resource: 'hiku_action', action_id: event.actionId, tool: event.tool, decision: event.decision },
    });

  /** The outcome row after the gated decision row: its failure is logged, never thrown (it already ran). */
  const auditOutcome = async (req: Request, event: { actionId: string; tool: string; decision: string }) => {
    try {
      await audit(req, event);
    } catch {
      log.error('error_unhandled', { error_type: 'hiku_action_outcome_audit_failed' });
    }
  };

  router.post('/actions/:id/confirm', async (req, res) => {
    try {
      const id = String(req.params.id ?? '');
      if (!UUID_RE.test(id)) return notFound(res);
      const body = confirmBodySchema.safeParse(req.body ?? {});
      if (!body.success) return fail(res, 400, 'invalid_request');
      let tool = '';
      const result = await confirmAction(
        depsFor(async (event) => {
          tool = event.tool;
          // Fail-closed (resource.update): a throw here stops the execution.
          await audit(req, { actionId: event.actionId, tool: event.tool, decision: event.decision });
        }),
        {
          actionId: id.toLowerCase(),
          user: actionUser(req.authUser!),
          previewHash: body.data.preview_hash,
          session: sessionOf(req),
          actor: { email: req.authUser!.email ?? null, ip: req.ip ?? null },
        },
      );
      switch (result.http) {
        case 200:
          await auditOutcome(req, { actionId: result.actionId, tool, decision: result.status });
          return res.status(200).json({
            data: {
              action_id: result.actionId,
              status: result.status,
              code: result.code,
              verification: result.verification ? { status: result.verification.status } : null,
              new_action_id: result.newActionId,
              confirmation_turn_id: result.confirmationTurnId,
              // S4 review M1: the fixed sentence for an outcome nobody can tell yet (status 'unknown').
              message: result.status === 'unknown' ? result.notice ?? HIKU_GUARD_TEXT.outcomeUnknown : null,
            },
          });
        case 404:
          return notFound(res);
        case 409:
          return fail(res, 409, result.code, result.code === 'already_decided' ? HIKU_ACTION_TEXT.alreadyDecided : HIKU_ACTION_TEXT.hashMismatch);
        case 410:
          return fail(res, 410, 'expired', HIKU_ACTION_TEXT.expired);
        case 503:
          return fail(res, 503, 'audit_unavailable', HIKU_ACTION_TEXT.auditUnavailable);
        case 500:
          return serverError(res);
      }
    } catch {
      serverError(res);
    }
  });

  router.post('/actions/:id/decline', async (req, res) => {
    try {
      const id = String(req.params.id ?? '');
      if (!UUID_RE.test(id)) return notFound(res);
      if (!declineBodySchema.safeParse(req.body ?? {}).success) return fail(res, 400, 'invalid_request');
      const result = await declineAction(depsFor(), { actionId: id.toLowerCase(), user: actionUser(req.authUser!), session: sessionOf(req) });
      switch (result.http) {
        case 200: {
          // The decline is committed: a failed read for the audit row never turns this into an error (R65).
          const loaded = await rt.store.getPendingAction(result.actionId).catch(() => null);
          await auditOutcome(req, { actionId: result.actionId, tool: loaded?.action.tool ?? '', decision: 'declined' });
          return res.status(200).json({ data: { action_id: result.actionId, status: 'declined', confirmation_turn_id: result.confirmationTurnId } });
        }
        case 404:
          return notFound(res);
        case 409:
          return fail(res, 409, 'already_decided', HIKU_ACTION_TEXT.alreadyDecided);
        case 410:
          return fail(res, 410, 'expired', HIKU_ACTION_TEXT.expired);
      }
    } catch {
      serverError(res);
    }
  });

  router.post('/admin/clear-halt', async (req, res) => {
    try {
      if (req.authUser?.appRole !== 'admin') return notFound(res);
      const body = clearHaltBodySchema.safeParse(req.body ?? {});
      if (!body.success) return fail(res, 400, 'invalid_request');
      const before = await rt.store.getRuntimeState();
      // Fail-closed audit BEFORE the change: no audit row, the halt stays.
      await recordAudit(req, 'resource.update', 200, {
        metadata: { resource: 'hiku_runtime', action: 'clear_halt', reason: body.data.reason, halted: before.halted, previous_reason: before.haltedReason },
      });
      const cleared = await rt.store.clearHalt();
      res.status(200).json({ data: { cleared: cleared.cleared, previous_reason: cleared.previousReason } });
    } catch {
      serverError(res);
    }
  });

  return router;
}
