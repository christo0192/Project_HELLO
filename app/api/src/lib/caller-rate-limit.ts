/**
 * The first request limit of the API, with an own allowance for each kind of caller, so that none can
 * use up another's (RATE_LIMIT_PER_CALLER; off = one limit by address, createRateLimitMiddleware).
 *
 *   worker    a worker route with a valid worker secret: one allowance each for the phone workers,
 *             the Lexy workers, the interview watcher and the rest (RATE_LIMIT_WORKER)
 *   webhook   a webhook of an outside service: per service and address (RATE_LIMIT_WEBHOOK). The
 *             signature is checked later, over the body, so the refused ones are counted when they are
 *             answered: an address may have at most RATE_LIMIT_IP refused calls per service. Not for
 *             Recall: its calls come through the website and share an address with its visitors
 *   user      a bearer token this project signed: per account (RATE_LIMIT_USER). The signature is
 *             checked here with the published key, without asking the sign-in service
 *   address   everything else, wrong secrets and tokens included: per address (RATE_LIMIT_IP)
 *
 * This chooses who pays for a request and grants nothing: every route still checks its caller itself.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { extractBearerToken } from './auth.js';
import type { LocalTokenVerify } from './jwt-verify.js';
import { getClientIp, getRateLimitStore, consumeToken, refillBucket, spendOrRefuse, type RateLimitConfig } from './rate-limit.js';

export interface CallerRateLimits {
  readonly address: RateLimitConfig;
  readonly user: RateLimitConfig;
  readonly worker: RateLimitConfig;
  readonly webhook: RateLimitConfig;
  /** Null = no local check possible: signed-in people then count by address. */
  readonly verify: LocalTokenVerify | null;
}

type Lane = 'address' | 'user' | 'worker' | 'webhook' | 'webhook_refused';

const MIN_SECRET_LENGTH = 32;
const WEBHOOK_PATH = /^\/api\/integrations\/(?:(ashby|livekit-phone|whatsapp)\/webhook|(recall)\/(?:webhook|realtime)|(plivo|plivo-callback|ashby-partner)\/.+?)\/?$/i;

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function isSecret(bearer: string, configured: string | undefined): boolean {
  return !!configured && configured.length >= MIN_SECRET_LENGTH && timingSafeEqual(digest(bearer), digest(configured));
}

/** Which worker allowance pays, or null when this is not a worker route with a valid secret. */
function workerGroup(req: Request): string | null {
  const area = /^\/api\/internal\/([a-z0-9-]+)/.exec(req.path)?.[1];
  if (!area && req.path !== '/api/livekit/worker-context') return null;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
  const bearer = auth.slice(7);
  if (isSecret(bearer, process.env.WORKER_CONTEXT_SECRET)) return area === 'phone' || area === 'r1' ? area : 'other';
  if (isSecret(bearer, process.env.R1_INTEGRITY_SERVICE_SECRET)) return 'watcher';
  return null;
}

/** True when an earlier limit counted this request as a worker's. */
export function isWorkerRequest(res: Response): boolean {
  return res.locals.rateLimitLane === 'worker';
}

const LOG_INTERVAL_MS = 60_000;

export function createCallerRateLimit(limits: CallerRateLimits): RequestHandler {
  const refusals = new Map<Lane, { count: number; loggedAt: number }>();
  /** One line a minute per kind of caller, with a count and never an address or a key. */
  const logRefusal = (lane: Lane): void => {
    const seen = refusals.get(lane) ?? { count: 0, loggedAt: -Infinity };
    seen.count += 1;
    const now = Date.now();
    if (now - seen.loggedAt >= LOG_INTERVAL_MS) {
      console.warn(`[rate-limit] 429 caller=${lane} count=${seen.count}`);
      seen.count = 0;
      seen.loggedAt = now;
    }
    refusals.set(lane, seen);
  };
  const spend = (res: Response, next: NextFunction, lane: Lane, key: string, config: RateLimitConfig): void => {
    res.locals.rateLimitLane = lane;
    if (spendOrRefuse(res, key, config)) next();
    else logRefusal(lane);
  };

  const webhook = (req: Request, res: Response, next: NextFunction, service: string): void => {
    const address = getClientIp(req);
    const refusedKey = `caller:webhook-refused:${service}:${address}`;
    const refused = service === 'recall' ? undefined : getRateLimitStore().get(refusedKey);
    if (refused && refillBucket(refused, Date.now(), limits.address).tokens < 1) {
      spend(res, next, 'webhook_refused', refusedKey, limits.address);
      return;
    }
    res.on('finish', () => {
      if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429) consumeToken(refusedKey, limits.address);
    });
    spend(res, next, 'webhook', `caller:webhook:${service}:${address}`, limits.webhook);
  };

  const userOf = async (req: Request): Promise<string | null> => {
    const token = limits.verify ? extractBearerToken(req.headers.authorization) : null;
    if (!token) return null;
    try {
      const verified = await limits.verify!(token);
      return verified.kind === 'ok' ? verified.claims.sub : null;
    } catch {
      return null;
    }
  };

  return (req, res, next) => {
    const group = workerGroup(req);
    if (group) {
      spend(res, next, 'worker', `caller:worker:${group}`, limits.worker);
      return;
    }
    const service = WEBHOOK_PATH.exec(req.path)?.slice(1).find(Boolean)?.toLowerCase();
    if (service) {
      webhook(req, res, next, service);
      return;
    }
    userOf(req).then((user) => {
      if (user) spend(res, next, 'user', `caller:user:${user}`, limits.user);
      else spend(res, next, 'address', `global:ip:${getClientIp(req)}`, limits.address);
    }).catch(next);
  };
}
