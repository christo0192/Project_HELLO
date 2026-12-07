/**
 * M039: the SHARED VIEWER, a principal that is not an app role.
 *
 * Someone signed in with Google on an Interview Kickstart or Dexity Workspace
 * account, with no app role, who opens a shared candidate link. The GLOBAL
 * requireAuth (lib/auth.ts, opt-in `sharedCheck`) asks `createSharedPrincipalCheck`
 * only after the allowlist denied a verified login; the gate in
 * lib/shared-viewer-routes.ts then allows that principal its exact GET reads and
 * nothing else.
 *
 * The check, on the already-verified user, false on any doubt (never a throw):
 *   1. a canonical UUID user id
 *   2. a Supabase-confirmed email
 *   3. an accepted company address (the ONE domain list, `normalizeEmailForAccess`)
 *   4. the token's `sub` is this user and its `session_id` a canonical UUID
 *   5. `resolve_shared_viewer_access(user, session)` answers ok with `has_role`
 *      false (0157: the switch, the login, the Google Workspace proof, THIS
 *      session an oauth sign-in, no disabled allowlist entry). "Switched off",
 *      "denied" and `has_role` true all stay today's 403.
 *
 * A denial writes nothing (as the staff sign-in check): any Google account
 * could otherwise make the API write one audit row per call.
 */

import { normalizeEmailForAccess, parseJwtPayload, type SharedPrincipalCheck } from './auth.js';
import { supabase } from './supabase.js';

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

/**
 * M039 revision 2: the check the GLOBAL requireAuth runs when the allowlist denied a verified login
 * (lib/auth.ts `resolveFullAuth`, opt-in `sharedCheck`). Steps 1-5 above on the already-verified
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
