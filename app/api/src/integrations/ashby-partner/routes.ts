/**
 * ashby-partner/routes.ts — the partner API Ashby calls (marketplace Assessments).
 *
 *   POST /api/integrations/ashby-partner/assessment.list
 *   POST /api/integrations/ashby-partner/assessment.start
 *   POST /api/integrations/ashby-partner/assessment.cancel
 *
 * Mounted in app.ts BEFORE recruiter auth, beside the other integration receivers:
 * its trust boundary is the partner API key (auth.ts), not a staff session. The
 * global per-IP limiter still applies in front of it.
 *
 * DARK (owner ruling M1). Unless ASHBY_PARTNER_ENABLED is the literal `true`, the
 * first middleware answers 404 with an empty body for every method and path under
 * the prefix: no body read, no key check, no database call, no log line. Enabled,
 * any other method or path is still an empty 404 with no work, and nothing under
 * the prefix ever falls through to the staff auth middleware.
 *
 * Per route, in order: auth (per-IP failure bucket, key, connection, per-key
 * bucket), then this router's own JSON parser capped at 32 kB (the global parser
 * is mounted after auth, app.ts), then the handler. A body is never read for an
 * unauthenticated caller.
 *
 * Responses follow Ashby's documented shapes (errors.ts). Every answer is
 * `Cache-Control: no-store`, writes one partner_request_log row (endpoint, closed
 * outcome, status, salted IP hash; never a body, header, key or personal data)
 * and one metadata-only log line. A 401 is recorded with a null connection. Two
 * answers record nothing, by design, because they make no database call at all:
 * the dark 404 and the 429 of the per-IP auth-failure bucket.
 *
 * R1 IS A /book INVITATION (M042 part B, slice S3). `assessment.start` writes an invitation and its
 * mail (products/r1-book.ts, `partner_start_r1_invitation`); it refuses `mail_unavailable` while the
 * invitation mail cannot be sent. WHO SENDS IT (0211) is the connection's `invite_mail_by`: 'hiku' as
 * above, or 'ashby' (home connection only) where the recruiter sends the /book link with Ashby's own
 * email, so no HIKU mail, switch, provider or key is needed and Ashby is told "Waiting for the
 * candidate to book" instead of "Invited" (view.ts `ashbyStartStatus`, worded from the mode the start
 * function answered). `assessment.cancel` reads the assessment's current booking and
 * round through `partner_assessment_view`. Part A's browser start is retired (0167, ruling R6). The
 * invitation address, its HMACs, the invitation id, token and link never reach a response, a log
 * line or a request-log row.
 *
 * CHRISTY'S PHONE SCREENING (product `phone`, 0213; products/phone.ts). Listed and startable only when
 * ASHBY_PARTNER_PRODUCTS and the connection's products both name `phone`, the connection is the HOME
 * one, and ASHBY_PARTNER_UPDATES_ENABLED is on (without updates its status could never change);
 * otherwise the type is neither listed nor startable (`type_unavailable`). The start only starts
 * reporting (the Ashby stage move is what makes Christy call) and drops the candidate's name and email.
 * `assessment.cancel` reads the view once and goes by the STORED assessment's product: a phone row is
 * cancelled (and Christy stopped for that application) even after the product was switched off.
 *
 * CALL NOW (CHRISTY) (0214). A phone type with `call_now` is listed and startable only while
 * ASHBY_PARTNER_CALL_NOW_ENABLED is on too (otherwise not listed, and a start is `type_unavailable`
 * before any call-now function runs). Its start then presses the request once
 * (`partner_press_call_now`); a failed press is left to the 60 s reconcile.
 */

import { createHmac } from 'node:crypto';
import express, { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import { supabase } from '../../lib/supabase.js';
import { createLogger, type LoggerDeps } from '../../lib/logger.js';
import { getClientIp } from '../../lib/rate-limit.js';
import { getR1Config } from '../../lib/r1/config.js';
import {
  loadAshbyPartnerConfig,
  loadAshbyPartnerUpdatesConfig,
  loadAshbyPartnerCallNowEnabled,
  loadHikuMailConfig,
  type AshbyPartnerConfig,
  type HikuMailConfig,
} from './config.js';
import { createPartnerAuth, principalOf, type PartnerReply } from './auth.js';
import {
  ALREADY_ASSESSING_MESSAGE,
  PHONE_START_REFUSAL_MESSAGES,
  START_REFUSAL_MESSAGES,
  incompleteRequestMessage,
  partnerError,
  type PartnerEndpoint,
} from './errors.js';
import { parseCancelRequest, parseStartRequest, type StartRequest } from './schemas.js';
import { createSupabasePartnerRouteStore, type InviteMailBy, type PartnerRouteStore, type PartnerStore } from './store.js';
import { cancelR1BookAssessment, startR1BookInvitation } from './products/r1-book.js';
import { cancelPhonePartnerAssessment, startPhoneAssessment } from './products/phone.js';
import { ashbyStartStatus, type AshbyDataValue } from './view.js';

/** Request bodies above this many bytes are refused with 413 before parsing. */
export const PARTNER_BODY_LIMIT = '32kb';

export interface AshbyPartnerRouterDeps {
  /** Read per request; defaults to loadAshbyPartnerConfig(process.env). */
  config?: () => AshbyPartnerConfig;
  /** Built lazily on the first enabled request when not given. */
  store?: PartnerRouteStore;
  /** The HIKU mail switches and keys, read per start; defaults to loadHikuMailConfig(process.env). */
  mailConfig?: () => HikuMailConfig;
  nowMs?: () => number;
  r1Enabled?: () => boolean;
  /** A fresh invitation id per start (tests pin it); defaults to a random UUID. */
  newInviteId?: () => string;
  /** ASHBY_PARTNER_UPDATES_ENABLED, read per request: the phone product is offered only while it is on. */
  updatesEnabled?: () => boolean;
  /** ASHBY_PARTNER_CALL_NOW_ENABLED (with the partner switch), read per request (0214). */
  callNowEnabled?: () => boolean;
  ip?: (req: Request) => string;
  logger?: LoggerDeps;
}

const ENDPOINT_BY_PATH: Readonly<Record<string, PartnerEndpoint>> = {
  '/assessment.list': 'assessment.list',
  '/assessment.start': 'assessment.start',
  '/assessment.cancel': 'assessment.cancel',
};

function endpointOf(req: Request): PartnerEndpoint {
  return ENDPOINT_BY_PATH[req.path] ?? 'unknown';
}

/** The inline status of a fresh invitation, in the words of the mode it was started in. */
function startedUpdateRequest(assessmentId: string, nowMs: number, inviteMailBy: InviteMailBy) {
  return { assessment_id: assessmentId, timestamp: nowMs, assessment_status: ashbyStartStatus(inviteMailBy) };
}

/** The inline status of a phone start: what the first computed view says (products/phone.ts). */
function phoneStartedUpdateRequest(assessmentId: string, nowMs: number, status: AshbyDataValue) {
  return { assessment_id: assessmentId, timestamp: nowMs, assessment_status: status };
}

function cancelledUpdateRequest(assessmentId: string, nowMs: number) {
  return {
    assessment_id: assessmentId,
    timestamp: nowMs,
    cancelled_reason: { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'Cancelled in Ashby' },
  };
}

export function createAshbyPartnerRouter(deps: AshbyPartnerRouterDeps = {}): Router {
  const config = deps.config ?? (() => loadAshbyPartnerConfig(process.env));
  const nowMs = deps.nowMs ?? Date.now;
  const ip = deps.ip ?? getClientIp;
  const mailConfig = deps.mailConfig ?? (() => loadHikuMailConfig(process.env));
  const r1Enabled = deps.r1Enabled ?? (() => getR1Config().enabled);
  const updatesEnabled = deps.updatesEnabled ?? (() => loadAshbyPartnerUpdatesConfig(process.env).updatesEnabled);
  const callNowEnabled = deps.callNowEnabled ?? (() => loadAshbyPartnerCallNowEnabled(process.env));
  const logger = createLogger('ashby-partner', deps.logger);
  let lazyStore: PartnerRouteStore | undefined = deps.store;
  const store = (): PartnerRouteStore => (lazyStore ??= createSupabasePartnerRouteStore(supabase as never));

  const background = (code: string): void => {
    logger.warn('unknown_event', { error_category: code });
  };

  /** Sends, then records: one request-log row and one log line, codes only. */
  async function reply(req: Request, res: Response, r: PartnerReply): Promise<void> {
    const endpoint = endpointOf(req);
    res.setHeader('Cache-Control', 'no-store');
    if (r.retryAfterSec !== undefined) res.setHeader('Retry-After', String(r.retryAfterSec));
    if (r.body === null) res.status(r.status).end();
    else res.status(r.status).json(r.body);
    logger[r.status >= 500 ? 'error' : 'info']('unknown_event', {
      schema: endpoint,
      error_category: r.outcome,
      http_status: r.status,
    });
    try {
      const salt = config().ipSalt;
      await store().logRequest({
        connectionId: r.connectionId,
        endpoint,
        outcome: r.outcome,
        httpStatus: r.status,
        ipHash: createHmac('sha256', salt).update(ip(req)).digest('hex'),
        at: new Date(nowMs()).toISOString(),
      });
    } catch {
      background('request_log_failed');
    }
  }

  const router = Router();

  // 1. Dark gate: nothing below runs, nothing is read.
  router.use((_req, res, next) => {
    if (!config().enabled) {
      res.status(404).end();
      return;
    }
    next();
  });

  const auth = createPartnerAuth({ store: lazyStoreProxy(), nowMs, ip, reply, onBackgroundError: background });
  /** The auth module reads the store through this proxy so the Supabase adapter is built lazily. */
  function lazyStoreProxy(): PartnerStore {
    return {
      findKey: (k) => store().findKey(k),
      touchKey: (a, b, c) => store().touchKey(a, b, c),
      listActiveTypes: (c) => store().listActiveTypes(c),
      findType: (c, t) => store().findType(c, t),
      findAssessment: (c, a) => store().findAssessment(c, a),
      readRound: (r) => store().readRound(r),
      cancelRound: (r, v) => store().cancelRound(r, v),
      settleAssessment: (c, a, s, x, n) => store().settleAssessment(c, a, s, x, n),
      logRequest: (e) => store().logRequest(e),
    };
  }

  const parseJson = express.json({ limit: PARTNER_BODY_LIMIT });

  const handler = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next) => {
    fn(req, res).catch(next);
  };

  /**
   * Products listable/startable for this connection: env switch, connection, and implemented. `phone`
   * also needs the update switch and the HOME connection, both read only when `phone` is otherwise on
   * (so with `phone` off nothing here reads anything more than before).
   */
  async function enabledProducts(res: Response): Promise<Set<string>> {
    const principal = principalOf(res);
    const fromEnv = config().products;
    const products = new Set(principal.connectionProducts.filter((p) => (fromEnv as ReadonlySet<string>).has(p)));
    if (products.has('phone') && (!updatesEnabled() || !(await store().isHomeConnection(principal.connectionId)))) {
      products.delete('phone');
    }
    return products;
  }

  router.post('/assessment.list', auth, parseJson, handler(async (req, res) => {
    const { connectionId } = principalOf(res);
    const products = await enabledProducts(res);
    const types = products.size === 0 ? [] : await store().listActiveTypes(connectionId);
    const results = types
      .filter((t) => t.active && products.has(t.product))
      // 0214: a Call now type only while its own switch is on.
      .filter((t) => t.callNow !== true || callNowEnabled())
      .map((t) => ({ assessment_type_id: t.id, name: t.name, description: t.description ?? '' }));
    await reply(req, res, { status: 200, body: { success: true, results }, outcome: 'listed', connectionId });
  }));

  router.post('/assessment.start', auth, parseJson, handler(async (req, res) => {
    const { connectionId, inviteMailBy } = principalOf(res);
    const refuse = (code: keyof typeof START_REFUSAL_MESSAGES) =>
      reply(req, res, { status: 422, body: { message: START_REFUSAL_MESSAGES[code] }, outcome: code, connectionId });

    const parsed = parseStartRequest(req.body);
    if (!parsed.ok) {
      await reply(req, res, {
        status: 422,
        body: { message: incompleteRequestMessage(parsed.field) },
        outcome: 'invalid_input',
        connectionId,
      });
      return;
    }
    const request = parsed.request;

    // Guard 1: the type is this connection's, active, and its product switched on.
    const products = await enabledProducts(res);
    const type = products.size === 0 ? null : await store().findType(connectionId, request.assessmentTypeId);
    if (!type || !type.active || !products.has(type.product) || (type.product !== 'r1' && type.product !== 'phone')) {
      return refuse('type_unavailable');
    }
    // 0214: a Call now type is a phone type, startable only while its own switch is on.
    if (type.callNow === true && (type.product !== 'phone' || !callNowEnabled())) {
      return refuse('type_unavailable');
    }
    if (type.product === 'phone') {
      await startPhone(req, res, connectionId, request, type.callNow === true);
      return;
    }
    // Guard 2: Ashby's application status.
    if (request.applicationStatus !== 'Active') return refuse('application_not_active');

    // The invitation: mail available (in 'hiku' mode), the address normalised, then one transaction
    // (0166, 0211) that reads the mode again under the connection's lock.
    const outcome = await startR1BookInvitation(
      { store: store(), nowMs, r1Enabled, mailConfig, newInviteId: deps.newInviteId },
      connectionId,
      request,
      inviteMailBy,
    );
    if (outcome.kind === 'invalid_email') {
      await reply(req, res, {
        status: 422,
        body: { message: incompleteRequestMessage('candidate.email') },
        outcome: 'invalid_input',
        connectionId,
      });
      return;
    }
    if (outcome.kind === 'already_assessing') {
      await reply(req, res, { status: 409, body: { message: ALREADY_ASSESSING_MESSAGE }, outcome: 'already_assessing', connectionId });
      return;
    }
    if (outcome.kind === 'refused') return refuse(outcome.code);
    await reply(req, res, {
      status: 200,
      body: {
        success: true,
        results: {
          assessment_id: outcome.assessmentId,
          update_request: startedUpdateRequest(outcome.assessmentId, nowMs(), outcome.inviteMailBy),
        },
      },
      outcome: outcome.kind === 'started' ? 'started' : 'replayed',
      connectionId,
    });
  }));

  /**
   * Christy's phone start (guard 1 passed). Guard 2 for phone: a Hired or Archived application is
   * refused; `Lead` is accepted, because reporting a Christy screening starts nothing and a lead can sit
   * in New Lead. The name and email in the request go no further than this process.
   */
  async function startPhone(
    req: Request,
    res: Response,
    connectionId: string,
    request: StartRequest,
    callNow: boolean,
  ): Promise<void> {
    const refuse = (code: keyof typeof PHONE_START_REFUSAL_MESSAGES) =>
      reply(req, res, { status: 422, body: { message: PHONE_START_REFUSAL_MESSAGES[code] }, outcome: code, connectionId });
    if (request.applicationStatus !== 'Active' && request.applicationStatus !== 'Lead') return refuse('application_not_active');
    const outcome = await startPhoneAssessment({ store: store(), nowMs }, connectionId, request, { callNow });
    if (outcome.kind === 'already_assessing') {
      await reply(req, res, { status: 409, body: { message: ALREADY_ASSESSING_MESSAGE }, outcome: 'already_assessing', connectionId });
      return;
    }
    if (outcome.kind === 'refused') return refuse(outcome.code);
    await reply(req, res, {
      status: 200,
      body: {
        success: true,
        results: {
          assessment_id: outcome.assessmentId,
          update_request: phoneStartedUpdateRequest(outcome.assessmentId, nowMs(), outcome.inlineStatus),
        },
      },
      outcome: outcome.kind === 'started' ? 'started' : 'replayed',
      connectionId,
    });
  }

  router.post('/assessment.cancel', auth, parseJson, handler(async (req, res) => {
    const { connectionId } = principalOf(res);
    const assessmentId = parseCancelRequest(req.body);
    if (!assessmentId) {
      await reply(req, res, { status: 200, body: partnerError('invalid_input'), outcome: 'invalid_input', connectionId });
      return;
    }
    // One view read tells the products apart by the STORED assessment (not by today's switches).
    const first = await store().readAssessmentView(connectionId, assessmentId);
    const outcome = first.status === 'ok' && first.view.assessment.product === 'phone'
      ? await cancelPhonePartnerAssessment({ store: store(), nowMs }, connectionId, assessmentId)
      : await cancelR1BookAssessment({ store: store(), nowMs }, connectionId, assessmentId, first);
    if (outcome.kind === 'not_found' || outcome.kind === 'conflict') {
      await reply(req, res, { status: 200, body: partnerError(outcome.kind), outcome: outcome.kind, connectionId });
      return;
    }
    const results = outcome.kind === 'cancelled'
      ? { assessment_id: assessmentId, update_request: cancelledUpdateRequest(assessmentId, nowMs()) }
      : { assessment_id: assessmentId };
    await reply(req, res, { status: 200, body: { success: true, results }, outcome: outcome.kind, connectionId });
  }));

  // Anything else under the prefix: an empty 404, no work.
  router.use((_req, res) => {
    res.status(404).end();
  });

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    if (res.headersSent) return;
    const connectionId = (res.locals.ashbyPartner as { connectionId?: string } | undefined)?.connectionId ?? null;
    const type = (err as { type?: unknown } | null)?.type;
    if (type === 'entity.too.large') {
      void reply(req, res, { status: 413, body: partnerError('payload_too_large'), outcome: 'payload_too_large', connectionId });
      return;
    }
    if ((typeof type === 'string' && type.startsWith('entity.')) || type === 'encoding.unsupported' || type === 'charset.unsupported') {
      if (endpointOf(req) === 'assessment.start') {
        void reply(req, res, { status: 422, body: { message: incompleteRequestMessage('body') }, outcome: 'invalid_json', connectionId });
      } else {
        void reply(req, res, { status: 200, body: partnerError('invalid_json'), outcome: 'invalid_json', connectionId });
      }
      return;
    }
    void reply(req, res, { status: 500, body: partnerError('internal_error'), outcome: 'internal_error', connectionId });
  };
  router.use(onError);

  return router;
}

/** The production router: dark unless ASHBY_PARTNER_ENABLED=true. Building it does no I/O. */
export const ashbyPartnerRouter = createAshbyPartnerRouter();
