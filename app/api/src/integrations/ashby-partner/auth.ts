/**
 * ashby-partner/auth.ts — how a request from Ashby is authenticated.
 *
 * Ashby calls partners with HTTP Basic auth carrying the API key the customer
 * pasted into Ashby ("Put your API key as the basic auth username and leave the
 * password blank", Ashby BasicAuth scheme, read 2026-12-08). We accept exactly
 * two shapes: the key as the username with an empty password, or the key as the
 * password with an empty username. Anything else is a 401.
 *
 * Order (each step only if the previous passed):
 *   1. auth-failure buckets, read from memory before ANY database call (429 when
 *      empty). All partner traffic comes from Ashby's servers, so many customers
 *      share source IPs: the fine bucket is keyed on the IP AND the presented key's
 *      public key id (or the IP and `-` when the header does not parse to the key
 *      shape), so one customer's wrong key never locks out another customer's
 *      valid key from the same IP. A coarse per-IP ceiling (120 a minute) stops a
 *      caller from dodging the fine bucket by inventing a new key id per request,
 *      each of which would cost a database lookup;
 *   2. header shape and key shape (`hlp_<key_id>_<secret>`, keys.ts);
 *   3. one lookup by the public key id; the secret's SHA-256 is compared in
 *      constant time against the stored digest, or against a fixed digest when
 *      the id is unknown, so both paths do the same work;
 *   4. key `active` and connection `sandbox` or `active`;
 *   5. per-key request bucket: over the limit -> 429.
 * Every failure of 2-4 spends one token of its fine bucket and of the IP ceiling, and answers
 * the same 401 body. The connection comes ONLY from the key.
 *
 * `last_used_at` is written at most once a minute per key per process (and the
 * SQL predicate skips the write when another process wrote within the minute),
 * after the request is let through, without awaiting it.
 *
 * Never logged or stored: the Authorization header, the key, the secret.
 */

import type { NextFunction, Request, Response } from 'express';
import { consumeToken, getRateLimitStore, refillBucket, type RateLimitConfig } from '../../lib/rate-limit.js';
import { partnerError, type PartnerErrorEnvelope } from './errors.js';
import { parsePartnerApiKey, partnerSecretMatches } from './keys.js';
import type { InviteMailBy, PartnerStore } from './store.js';

/** At most 10 failed authentications per minute per (IP, presented key id), or per IP for unparseable headers. */
export const AUTH_FAILURE_LIMIT: RateLimitConfig = { limit: 10, windowSec: 60, maxKeys: 100_000 };
/** At most 120 failed authentications per minute per IP, whatever key id they name. */
export const AUTH_FAILURE_IP_CEILING: RateLimitConfig = { limit: 120, windowSec: 60, maxKeys: 100_000 };
/** At most 60 requests per key per minute. */
export const KEY_REQUEST_LIMIT: RateLimitConfig = { limit: 60, windowSec: 60, maxKeys: 100_000 };
/** `last_used_at` is refreshed at most this often per key. */
export const LAST_USED_REFRESH_MS = 60_000;

const AUTH_FAILURE_PREFIX = 'ashby-partner:auth-fail:';
const AUTH_FAILURE_IP_PREFIX = 'ashby-partner:auth-fail-ip:';
const KEY_PREFIX = 'ashby-partner:key:';
const LIVE_CONNECTION_STATES = new Set(['sandbox', 'active']);
const BASIC_RE = /^Basic ([A-Za-z0-9+/]{1,512}={0,2})$/;

export interface PartnerPrincipal {
  connectionId: string;
  keyRowId: string;
  connectionProducts: readonly string[];
  /**
   * Who sends the invitation mail on this connection, read with the connection in the key lookup
   * (0211). Only decides what the API checks before the start; the start function reads the mode
   * again under the connection's row lock and its answer is what the route words.
   */
  inviteMailBy: InviteMailBy;
}

export interface PartnerReply {
  status: number;
  body: PartnerErrorEnvelope | Record<string, unknown> | null;
  /** Closed outcome code for logs and partner_request_log. */
  outcome: string;
  connectionId: string | null;
  retryAfterSec?: number;
}

export interface PartnerAuthDeps {
  store: PartnerStore;
  nowMs: () => number;
  ip: (req: Request) => string;
  /** Sends the reply and records it (routes.ts). */
  reply: (req: Request, res: Response, r: PartnerReply) => Promise<void>;
  /** Called with a closed code when the background last_used_at write fails. */
  onBackgroundError?: (code: string) => void;
}

/** The key presented in a Basic header, or null for any other shape. */
export function presentedPartnerKey(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = BASIC_RE.exec(header.trim());
  if (!match) return null;
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  const user = decoded.slice(0, colon);
  const pass = decoded.slice(colon + 1);
  if (user.length > 0 && pass.length === 0) return user;
  if (user.length === 0 && pass.length > 0) return pass;
  return null;
}

/** Seconds until a failure bucket has a token again, or 0 when it has one. Reads memory only. */
function failureBackoffSec(key: string, config: RateLimitConfig, nowMs: number): number {
  const entry = getRateLimitStore().get(key);
  if (!entry) return 0;
  const refilled = refillBucket(entry, nowMs, config);
  if (refilled.tokens >= 1) return 0;
  const perSec = config.limit / config.windowSec;
  return Math.max(1, Math.ceil((1 - refilled.tokens) / perSec));
}

export function principalOf(res: Response): PartnerPrincipal {
  const principal = res.locals.ashbyPartner as PartnerPrincipal | undefined;
  if (!principal) throw new Error('ashby_partner_unauthenticated');
  return principal;
}

export function createPartnerAuth(deps: PartnerAuthDeps) {
  const lastTouched = new Map<string, number>();

  function touch(keyRowId: string, nowMs: number): void {
    const last = lastTouched.get(keyRowId);
    if (last !== undefined && nowMs - last < LAST_USED_REFRESH_MS) return;
    if (lastTouched.size >= 10_000) lastTouched.clear();
    lastTouched.set(keyRowId, nowMs);
    const now = new Date(nowMs).toISOString();
    const staleBefore = new Date(nowMs - LAST_USED_REFRESH_MS).toISOString();
    deps.store.touchKey(keyRowId, now, staleBefore).catch(() => deps.onBackgroundError?.('key_touch_failed'));
  }

  return async function partnerAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
    const nowMs = deps.nowMs();
    const ip = deps.ip(req);
    // Pure parsing, no I/O: decides which failure bucket this request belongs to.
    const presented = presentedPartnerKey(req.headers.authorization);
    const parsed = presented === null ? null : parsePartnerApiKey(presented);
    const failKey = `${AUTH_FAILURE_PREFIX}${ip}:${parsed ? parsed.keyId : '-'}`;
    const ipKey = `${AUTH_FAILURE_IP_PREFIX}${ip}`;

    const backoff = Math.max(
      failureBackoffSec(failKey, AUTH_FAILURE_LIMIT, nowMs),
      failureBackoffSec(ipKey, AUTH_FAILURE_IP_CEILING, nowMs),
    );
    if (backoff > 0) {
      // No database call of any kind, not even the request log.
      res.setHeader('Retry-After', String(backoff));
      res.setHeader('Cache-Control', 'no-store');
      res.status(429).json(partnerError('rate_limited'));
      return;
    }

    const deny = async (): Promise<void> => {
      consumeToken(failKey, AUTH_FAILURE_LIMIT, nowMs);
      consumeToken(ipKey, AUTH_FAILURE_IP_CEILING, nowMs);
      res.setHeader('WWW-Authenticate', 'Basic realm="ashby-partner"');
      await deps.reply(req, res, { status: 401, body: partnerError('unauthorized'), outcome: 'unauthorized', connectionId: null });
    };

    try {
      if (!parsed) return await deny();

      const record = await deps.store.findKey(parsed.keyId);
      const secretOk = partnerSecretMatches(parsed.secret, record?.secretSha256);
      if (
        !record || !secretOk || record.keyId !== parsed.keyId || record.keyStatus !== 'active'
        || !LIVE_CONNECTION_STATES.has(record.connection.status)
      ) {
        return await deny();
      }

      const limited = consumeToken(`${KEY_PREFIX}${record.keyRowId}`, KEY_REQUEST_LIMIT, nowMs);
      if (!limited.allowed) {
        res.setHeader('Retry-After', String(Math.ceil(limited.retryAfterSec)));
        await deps.reply(req, res, {
          status: 429,
          body: partnerError('rate_limited'),
          outcome: 'rate_limited',
          connectionId: record.connection.id,
        });
        return;
      }

      res.locals.ashbyPartner = {
        connectionId: record.connection.id,
        keyRowId: record.keyRowId,
        connectionProducts: record.connection.products,
        inviteMailBy: record.connection.inviteMailBy,
      } satisfies PartnerPrincipal;
      touch(record.keyRowId, nowMs);
      next();
    } catch {
      await deps.reply(req, res, { status: 500, body: partnerError('internal_error'), outcome: 'internal_error', connectionId: null });
    }
  };
}
