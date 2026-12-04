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
 *   6. `resolve_shared_viewer_access(user, session)` answers ok else 403
 *      (0157: the switch, the login, the Google Workspace proof, THIS session
 *      an oauth sign-in, no disabled allowlist entry). "Switched off" and
 *      "denied" give the same 403.
 *   7. `req.sharedViewer = { id }` — nothing else is kept on the request.
 *
 * A 403 is audited fail-open (`rbac.access_denied`, reason `shared_view_denied`).
 */

import type { NextFunction, Request, Response } from 'express';
import {
  authErrorBody,
  extractBearerToken,
  normalizeEmailForAccess,
  parseJwtPayload,
  verifyToken,
  type TokenVerifier,
} from './auth.js';
import { getAuditSink, minimizeIp, type AuditSink } from './audit.js';
import { supabase } from './supabase.js';

export interface SharedViewer {
  /** The Supabase Auth user id. Nothing else about the person is kept on the request. */
  readonly id: string;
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
export type SharedAccessDecision = 'ok' | 'denied' | 'disabled';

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
  /** Audit sink for denials. Defaults to the app's sink. */
  auditSink?: AuditSink;
}

export type SharedViewerResult =
  | { ok: true; viewer: SharedViewer }
  | { ok: false; status: 401 | 403; userId: string | null };

/** Lower-case canonical UUID only: what Supabase issues for user and session ids. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The default resolver: the 0157 RPC. An error, a throw or any other answer is `denied`. */
export function createDefaultSharedAccessResolver(db: SharedRpcClient = supabase as unknown as SharedRpcClient): SharedAccessResolver {
  return async (userId, sessionId) => {
    try {
      const { data, error } = await db.rpc('resolve_shared_viewer_access', {
        p_user_id: userId,
        p_session_id: sessionId,
      });
      if (error || !data || typeof data !== 'object') return 'denied';
      const status = (data as { status?: unknown }).status;
      if (status === 'ok') return 'ok';
      if (status === 'disabled') return 'disabled';
      return 'denied';
    } catch {
      return 'denied';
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
    if (!token) return { ok: false, status: 401, userId: null };

    const verified = await verifyToken(token, deps.getUser ? { getUser: deps.getUser } : {});
    if (!verified.ok) return { ok: false, status: verified.status, userId: null };
    const user = verified.user;
    const userId = CANONICAL_UUID.test(user.id) ? user.id : null;
    if (!userId) return { ok: false, status: 403, userId: null };

    if (user.emailVerified !== true) return { ok: false, status: 403, userId };
    if (normalizeEmailForAccess(user.email ?? '') === null) return { ok: false, status: 403, userId };

    // The token was verified above, so its claims are Supabase's own.
    const claims = parseJwtPayload(token);
    const sessionId = claims?.session_id;
    if (claims?.sub !== userId) return { ok: false, status: 403, userId };
    if (typeof sessionId !== 'string' || !CANONICAL_UUID.test(sessionId)) return { ok: false, status: 403, userId };

    let decision: SharedAccessDecision;
    try {
      decision = await deps.resolveShared(userId, sessionId);
    } catch {
      return { ok: false, status: 403, userId };
    }
    if (decision !== 'ok') return { ok: false, status: 403, userId };
    return { ok: true, viewer: { id: userId } };
  } catch {
    return { ok: false, status: 401, userId: null };
  }
}

/** A 403 on a shared route, recorded fail-open. Never throws. */
async function auditSharedDenial(req: Request, userId: string | null, sink: AuditSink): Promise<void> {
  try {
    await sink({
      event: 'rbac.access_denied',
      correlationId: (req as unknown as { correlationId?: string }).correlationId ?? null,
      userId,
      userRole: 'shared_viewer',
      method: req.method,
      path: `${req.baseUrl ?? ''}${req.path ?? ''}`,
      statusCode: 403,
      metadata: { resource: 'shared_view', reason: 'shared_view_denied' },
      timestamp: new Date().toISOString(),
      sourceIp: minimizeIp(req.ip ?? req.socket?.remoteAddress),
    });
  } catch {
    // Fail-open: a denial must never become a 500.
  }
}

/**
 * The shared viewer middleware. Attach it to the shared routes ONLY (never to a
 * prefix): it sets `req.sharedViewer` and never `req.authUser`.
 */
export function createRequireSharedViewer(deps: SharedViewerDeps = {}) {
  const resolveShared = deps.resolveShared ?? createDefaultSharedAccessResolver(deps.db);
  return (req: Request, res: Response, next: NextFunction): void => {
    resolveSharedViewer(req.headers.authorization, { getUser: deps.getUser, resolveShared })
      .then(async (result) => {
        if (!result.ok) {
          if (result.status === 403) await auditSharedDenial(req, result.userId, deps.auditSink ?? getAuditSink());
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
