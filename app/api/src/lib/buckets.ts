/**
 * Candidate buckets: the one place the routes ask the database (the candidate_bucket_* functions of 0225)
 * and read its answer. The database decides access from the login's confirmed email; the route passes only
 * the acting user's id, taken from the verified login and never from the request.
 *
 * An answer is `{ ok: true, ... }` or `{ ok: false, code }`. The refusal codes map to the statuses below (0228 adds
 * `auto_bucket`, `invalid_rule` and `not_matching`);
 * anything else, or a failed call, is a 503.
 */
import type { Request, Response } from 'express';
import { supabase } from './supabase.js';
import { createLogger } from './logger.js';
import { candidateScope } from './candidate-scope.js';

const logger = createLogger('buckets');

export type DbAnswer = { ok: true; [key: string]: unknown } | { ok: false; code: string };

const REFUSAL_STATUS: Record<string, number> = {
  not_found: 404,
  name_taken: 409,
  already_shared: 409,
  bucket_full: 409,
  bucket_limit: 409,
  share_limit: 409,
  thread_full: 409,
  invalid_name: 422,
  invalid_email: 422,
  empty_message: 422,
  cannot_share_with_self: 422,
  same_bucket: 422,
  // 0228: an automatic bucket takes no hand edits; a rule the database cannot keep; a post for someone who no
  // longer matches an automatic bucket's rule.
  auto_bucket: 422,
  invalid_rule: 422,
  not_matching: 409,
};

export function noStore(_req: Request, res: Response, next: () => void): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

export function unavailable(res: Response): void {
  res.status(503).json({ error: 'service_unavailable' });
}

export function invalidRequest(res: Response): void {
  res.status(400).json({ error: 'invalid_request' });
}

/** The same uniform 403 body as lib/rbac.ts. */
export function forbidden(res: Response): void {
  res.status(403).json({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
}

/** A shared principal (no HIKU role) may make only the entries of the shared-viewer list. */
export function refuseShared(req: Request, res: Response): boolean {
  if (req.authUser?.shared === true) {
    forbidden(res);
    return true;
  }
  return false;
}

/** The database answer, or null after a 503 was sent. */
export async function callDb(res: Response, fn: string, args: Record<string, unknown>): Promise<DbAnswer | null> {
  try {
    const { data, error } = await supabase.rpc(fn, args);
    if (error || !data || typeof data !== 'object' || Array.isArray(data) || typeof (data as { ok?: unknown }).ok !== 'boolean') {
      logger.error('db_error', { phase: fn });
      unavailable(res);
      return null;
    }
    return data as DbAnswer;
  } catch (err) {
    logger.error('error_unhandled', { error_type: err instanceof Error ? err.name : 'unknown', phase: fn });
    unavailable(res);
    return null;
  }
}

/** Sends the refusal of a `{ ok: false }` answer; returns true when it did. */
export function refused(res: Response, answer: DbAnswer): answer is { ok: false; code: string } {
  if (answer.ok) return false;
  const status = REFUSAL_STATUS[answer.code];
  if (!status) {
    logger.error('db_error', { phase: 'unknown_code' });
    unavailable(res);
    return true;
  }
  res.status(status).json({ error: answer.code });
  return true;
}

/** The acting user, from the verified login. */
export function actingUser(req: Request): string {
  return req.authUser!.id;
}

/** Staff = admin or interviewer and not a shared principal (the Candidates list's own rule for status and group). */
export function isStaffReader(req: Request): boolean {
  const user = req.authUser;
  return !!user && user.shared !== true && (user.appRole === 'admin' || user.appRole === 'interviewer');
}

/** Whose candidates the caller may add: null for everyone's, which is every staff role (lib/candidate-scope.ts). */
export function scopeOwner(req: Request): string | null {
  const scope = candidateScope(req.authUser);
  return scope.kind === 'owner' ? scope.ownerId : null;
}
