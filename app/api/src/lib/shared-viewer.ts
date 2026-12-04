/**
 * M039: the SHARED VIEWER, a principal that is not an app role.
 *
 * Someone signed in with Google on an Interview Kickstart or Dexity Workspace
 * account, with no app role, who opens a shared candidate link. They may call
 * exactly the three GET routes of routes/shared-view.ts and nothing else: this
 * module is used by those routes only, and it NEVER sets `req.authUser`, so
 * every other route keeps refusing them through the staff `requireAuth` exactly
 * as it does today (no allowlist entry → 403).
 *
 * Order, every failure a uniform 401/403 body (`authErrorBody`), never a 500:
 *   1. a Bearer token                                  else 401
 *   2. verified by Supabase Auth (`verifyToken`)       else 401 (or its 403)
 *   3. a Supabase-confirmed email                      else 403
 *   4. an accepted company address (the ONE domain list, `normalizeEmailForAccess`) else 403
 *   5. the token's `sub` is this user and its `session_id` a canonical UUID else 403
 *      (read from the token only AFTER step 2 verified it)
 *   6. `resolve_shared_viewer_access(user, session)` answers ok with a boolean
 *      `has_role` else 403 (0157: the switch, the login, the Google Workspace
 *      proof, THIS session an oauth sign-in, no disabled allowlist entry).
 *      "Switched off" and "denied" give the same 403.
 *   7. `req.sharedViewer = { id, hasRole }` — nothing else is kept on the request.
 *      `hasRole`: an ACTIVE allowlist entry is linked to this login (staff). The
 *      candidate routes ignore it (staff may use them, D5); GET /me does not
 *      call a staff login a shared viewer.
 *
 * A denial writes nothing (as the staff sign-in check): any Google account
 * could otherwise make the API write one audit row per call.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  authErrorBody,
  extractBearerToken,
  normalizeEmailForAccess,
  parseJwtPayload,
  verifyToken,
  type SharedPrincipalCheck,
  type TokenVerifier,
} from './auth.js';
import { supabase } from './supabase.js';

export interface SharedViewer {
  /** The Supabase Auth user id. */
  readonly id: string;
  /** An ACTIVE allowlist entry is linked to this login: a staff member, never told they are a shared viewer. */
  readonly hasRole: boolean;
}

declare global {
  namespace Express {
    interface Request {
      /** Set ONLY by createRequireSharedViewer, on the shared routes. Never implies `authUser`. */
      sharedViewer?: SharedViewer;
    }
  }
}

/** The database's answer (0157). Anything but `ok` is a 403. */
export type SharedAccessDecision =
  | { readonly status: 'ok'; readonly hasRole: boolean }
  | { readonly status: 'denied' }
  | { readonly status: 'disabled' };

export type SharedAccessResolver = (userId: string, sessionId: string) => Promise<SharedAccessDecision>;

/** The RPC surface the default resolver needs (the service-role client in production). */
export interface SharedRpcClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface SharedViewerDeps {
  /** Token verifier (tests). Defaults to Supabase Auth `getUser`. */
  getUser?: TokenVerifier;
  /** Access decision (tests). Defaults to the 0157 RPC through `db`. */
  resolveShared?: SharedAccessResolver;
  /** Service-role client for the default resolver. */
  db?: SharedRpcClient;
}

export type SharedViewerResult =
  | { ok: true; viewer: SharedViewer }
  | { ok: false; status: 401 | 403 };

/** Lower-case canonical UUID only: what Supabase issues for user and session ids. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const DENIED: SharedAccessDecision = Object.freeze({ status: 'denied' });

/**
 * The default resolver: the 0157 RPC. An error, a throw, any other answer, or an `ok` without a
 * boolean `has_role` (a malformed answer: never guess whether this is staff) is `denied`.
 */
export function createDefaultSharedAccessResolver(db: SharedRpcClient = supabase as unknown as SharedRpcClient): SharedAccessResolver {
  return async (userId, sessionId) => {
    try {
      const { data, error } = await db.rpc('resolve_shared_viewer_access', {
        p_user_id: userId,
        p_session_id: sessionId,
      });
      if (error || !data || typeof data !== 'object') return DENIED;
      const answer = data as { status?: unknown; has_role?: unknown };
      if (answer.status === 'ok' && typeof answer.has_role === 'boolean') return { status: 'ok', hasRole: answer.has_role };
      if (answer.status === 'disabled') return { status: 'disabled' };
      return DENIED;
    } catch {
      return DENIED;
    }
  };
}

/** Steps 1-6 above. Never rejects. */
export async function resolveSharedViewer(
  rawAuthorization: string | undefined,
  deps: { getUser?: TokenVerifier; resolveShared: SharedAccessResolver },
): Promise<SharedViewerResult> {
  try {
    const token = extractBearerToken(rawAuthorization);
    if (!token) return { ok: false, status: 401 };

    const verified = await verifyToken(token, deps.getUser ? { getUser: deps.getUser } : {});
    if (!verified.ok) return { ok: false, status: verified.status };
    const user = verified.user;
    const userId = CANONICAL_UUID.test(user.id) ? user.id : null;
    if (!userId) return { ok: false, status: 403 };

    if (user.emailVerified !== true) return { ok: false, status: 403 };
    if (normalizeEmailForAccess(user.email ?? '') === null) return { ok: false, status: 403 };

    // The token was verified above, so its claims are Supabase's own.
    const claims = parseJwtPayload(token);
    const sessionId = claims?.session_id;
    if (claims?.sub !== userId) return { ok: false, status: 403 };
    if (typeof sessionId !== 'string' || !CANONICAL_UUID.test(sessionId)) return { ok: false, status: 403 };

    let decision: SharedAccessDecision;
    try {
      decision = await deps.resolveShared(userId, sessionId);
    } catch {
      return { ok: false, status: 403 };
    }
    if (decision?.status !== 'ok') return { ok: false, status: 403 };
    return { ok: true, viewer: { id: userId, hasRole: decision.hasRole === true } };
  } catch {
    return { ok: false, status: 401 };
  }
}

/**
 * M039 revision 2: the check the GLOBAL requireAuth runs when the allowlist denied a verified login
 * (lib/auth.ts `resolveFullAuth`, opt-in `sharedCheck`). Steps 3-6 above on the already-verified
 * user (no second token verification). True only for `ok` with `has_role` false: `has_role` true
 * (an active allowlist entry, so the staff check failed for a passing reason) and every other answer
 * stay today's 403. Never rejects. A shared principal is never written anywhere (no membership row,
 * no allowlist entry): the RPC is read-only (0157).
 */
export function createSharedPrincipalCheck(resolveShared: SharedAccessResolver): SharedPrincipalCheck {
  return async (token, user) => {
    try {
      const userId = CANONICAL_UUID.test(user.id) ? user.id : null;
      if (!userId) return false;
      if (user.emailVerified !== true) return false;
      if (normalizeEmailForAccess(user.email ?? '') === null) return false;
      const claims = parseJwtPayload(token);
      const sessionId = claims?.session_id;
      if (claims?.sub !== userId) return false;
      if (typeof sessionId !== 'string' || !CANONICAL_UUID.test(sessionId)) return false;
      const decision = await resolveShared(userId, sessionId);
      return decision?.status === 'ok' && decision.hasRole === false;
    } catch {
      return false;
    }
  };
}

/**
 * The shared viewer middleware. Attach it to the shared routes ONLY (never to a
 * prefix): it sets `req.sharedViewer` and never `req.authUser`. A denial
 * answers 401/403 and writes nothing.
 */
export function createRequireSharedViewer(deps: SharedViewerDeps = {}) {
  const resolveShared = deps.resolveShared ?? createDefaultSharedAccessResolver(deps.db);
  return (req: Request, res: Response, next: NextFunction): void => {
    resolveSharedViewer(req.headers.authorization, { getUser: deps.getUser, resolveShared })
      .then((result) => {
        if (!result.ok) {
          res.status(result.status).json(authErrorBody(result.status));
          return;
        }
        req.sharedViewer = result.viewer;
        next();
      })
      .catch(() => {
        if (!res.headersSent) res.status(401).json(authErrorBody(401));
      });
  };
}
