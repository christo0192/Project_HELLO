/**
 * SEC-03: Role-Based Access Control.
 *
 * Enforces admin/interviewer/viewer least privilege:
 *   - viewer: read-only access to allowed resources
 *   - interviewer: on the six staff pages (Ask Hiku, Dashboard, Candidates, R1 interviews, Agents,
 *     Phone calendar) and what they open, the same as an admin, company-wide (M056, owner 2026-12-22)
 *   - admin: full access within single-org scope, and alone on the admin pages
 *
 * Denials happen before service-role query/mutation and generate
 * data-minimized audit attempts.
 */

import type { NextFunction, Request, Response } from 'express';
import type { AuthUser } from './auth.js';
import { cameThroughHiku } from './hiku-ticket.js';

// ── Role hierarchy ───────────────────────────────────────────────────

export type AppRole = 'admin' | 'interviewer' | 'viewer';

const ROLE_HIERARCHY: Record<AppRole, number> = {
  viewer: 0,
  interviewer: 1,
  admin: 2,
};

function roleLevel(role: AppRole): number {
  return ROLE_HIERARCHY[role] ?? -1;
}

/**
 * The same comparison `requireRole` makes, for a route whose contract fixes its
 * own 403 body (M031 business impact: `{ ok: false, error: 'forbidden' }`).
 * Unknown or missing roles are below every role.
 */
export function hasRoleAtLeast(role: AppRole | null | undefined, minRole: AppRole): boolean {
  if (!role) return false;
  return roleLevel(role) >= roleLevel(minRole);
}

/**
 * What every minimum-role gate asks: the person's role is high enough, or the request is Ask Hiku's own call
 * for an interviewer, proved by a one-use ticket for exactly this route (lib/hiku-ticket.ts, which also holds
 * the closed list of routes a ticket can be for). The role itself is never changed.
 */
export function passesRoleGate(req: Request, minRole: AppRole): boolean {
  return hasRoleAtLeast(req.authUser?.appRole, minRole) || (req.authUser !== undefined && cameThroughHiku(req));
}

// ── What a role may see and do on the six staff pages (M056) ─────────

/**
 * Everything on the six staff pages: Ask Hiku, Dashboard, Candidates, R1 interviews, Agents and Phone
 * calendar, with the pages they open. True for an admin and an interviewer, false for a viewer and for
 * anything that is not one of the three roles. The admin pages (Mission Control, Live Jobs, Scorebar) and
 * the pages hidden from interviewers do NOT ask this: they stay `requireRole('admin')`.
 */
const FULL_ACCESS_ROLES: ReadonlySet<string> = new Set<AppRole>(['admin', 'interviewer']);
export function hasFullAccess(role: string | null | undefined): boolean {
  return FULL_ACCESS_ROLES.has(role ?? '');
}

/**
 * Whose records a role may reach: every one (the roles listed here), or only those it owns (anything else).
 * An allow list, so an unknown or missing role is limited, never company-wide. It says nothing about what
 * the role may DO there; that is the route's gate, or `hasFullAccess`.
 */
const COMPANY_WIDE_ROLES: ReadonlySet<string> = new Set<AppRole>(['admin', 'interviewer', 'viewer']);
export function isOwnerLimited(role: string | null | undefined): boolean {
  return !COMPANY_WIDE_ROLES.has(role ?? '');
}

/** An id no record is owned by: what a limited caller with no id is filtered on. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

/** `isOwnerLimited` as a query filter: the owner id to filter on, or null when the caller sees every record. */
export function ownerFilterOf(user: { id?: string; appRole?: string } | null | undefined): string | null {
  return isOwnerLimited(user?.appRole) ? user?.id || NOBODY : null;
}

// ── Middleware factories ─────────────────────────────────────────────

/**
 * RBAC error body — stable, non-sensitive JSON.
 */
function forbiddenBody(): Record<string, unknown> {
  return {
    error: {
      type: 'authorization_error',
      message: 'Insufficient permissions',
    },
  };
}

/**
 * Require minimum role level. Calls next() if allowed, responds 403 otherwise.
 */
export function requireRole(minRole: AppRole) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!passesRoleGate(req, minRole)) {
      res.status(403).json(forbiddenBody());
      return;
    }
    next();
  };
}

/**
 * M039: `requireRole(minRole)` for staff, plus a SHARED VIEWER on a GET (lib/shared-viewer-routes.ts
 * already limited that principal to its exact reads). Used ONLY on a read the shared pages need that
 * staff gate above viewer (the phone transcript, routes/screening.ts). It never raises the shared
 * principal's role and never lowers the gate for staff: a staff viewer or interviewer gets exactly
 * what `requireRole(minRole)` gives them.
 */
export function requireRoleOrSharedViewer(minRole: AppRole) {
  const staffGate = requireRole(minRole);
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    if (user?.shared === true && user.active === true && user.appRole === 'viewer' && req.method === 'GET') {
      next();
      return;
    }
    staffGate(req, res, next);
  };
}

/**
 * M056: a read that ONLY the standalone WhatsApp page makes. That page is hidden from interviewers (owner
 * 2026-12-22), and a viewer keeps the reads it had, so this names who may read instead of a minimum role:
 * an admin and a viewer. An interviewer, or an unknown role, gets `requireRole`'s own 403. Never use it on a
 * route another page calls. (Calibration and Business impact refused a viewer already, so they are plain
 * admin gates.)
 */
const WHATSAPP_PAGE_READERS: ReadonlySet<string> = new Set<AppRole>(['admin', 'viewer']);
export function requireWhatsappPageReader(req: Request, res: Response, next: NextFunction): void {
  if (!WHATSAPP_PAGE_READERS.has(req.authUser?.appRole ?? '')) {
    res.status(403).json(forbiddenBody());
    return;
  }
  next();
}

/**
 * Require viewer role (read-only) — only GET/HEAD allowed.
 */
export function requireViewer(req: Request, res: Response, next: NextFunction): void {
  const user = req.authUser;
  if (!user) {
    res.status(403).json(forbiddenBody());
    return;
  }
  if (roleLevel(user.appRole) < roleLevel('viewer')) {
    res.status(403).json(forbiddenBody());
    return;
  }
  next();
}

/**
 * POST routes that only read, which a viewer may call like any GET, by their whole path. A candidate's
 * name in a search goes in a body because it may not go in a URL (lib/r1/queue.ts, routes/candidate-list.ts).
 */
const VIEWER_READ_POSTS: ReadonlySet<string> = new Set([
  '/api/interview-rounds/search',
  // M045 S10: the server-side Candidates list's reads that may carry search text (routes/candidate-list.ts).
  '/api/candidates/page',
  '/api/candidates/facets',
  '/api/candidates/review-next',
]);

/**
 * Candidate buckets: any staff role, a viewer included ("any user"), may create and use their own buckets.
 * Exact shape only: a write method on /api/buckets or /api/bucket-notifications, nothing wider. It does not
 * widen a shared viewer: the shared-viewer gate (lib/shared-viewer-routes.ts) has already cut that principal
 * to its six entries, and every mutating bucket route refuses a shared principal itself.
 */
const BUCKET_WRITE_PATH = /^\/api\/(buckets|bucket-notifications)(\/|$)/;
export function isViewerBucketWrite(method: string, path: string): boolean {
  return (method === 'POST' || method === 'PATCH' || method === 'DELETE') && BUCKET_WRITE_PATH.test(path);
}

/**
 * Viewer mutation guard: rejects non-GET/HEAD for viewers, but for VIEWER_READ_POSTS.
 * Must be used after requireAuth and requireViewer.
 */
export function viewerReadOnly(req: Request, res: Response, next: NextFunction): void {
  const user = req.authUser;
  if (!user) {
    res.status(403).json(forbiddenBody());
    return;
  }
  const readOnly = req.method === 'GET' || req.method === 'HEAD' || (req.method === 'POST' && VIEWER_READ_POSTS.has(req.path))
    || isViewerBucketWrite(req.method, req.path);
  if (user.appRole === 'viewer' && !readOnly) {
    res.status(403).json(forbiddenBody());
    return;
  }
  next();
}

/**
 * Require interviewer or above. For ownership checks, use requireOwnership.
 */
export function requireInterviewer(req: Request, res: Response, next: NextFunction): void {
  const user = req.authUser;
  if (!user) {
    res.status(403).json(forbiddenBody());
    return;
  }
  if (roleLevel(user.appRole) < roleLevel('interviewer')) {
    res.status(403).json(forbiddenBody());
    return;
  }
  next();
}

/**
 * Require admin role.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!passesRoleGate(req, 'admin')) {
    res.status(403).json(forbiddenBody());
    return;
  }
  next();
}

// ── Ownership helper ────────────────────────────────────────────────

/**
 * Ownership check for interviewer-scoped resources. No route uses it (M056: what an interviewer may reach
 * is `isOwnerLimited`); it keeps its old rule and is on the exceptions list of rbac-exceptions-guard.test.ts.
 *
 * Interviewers may only access resources they own (matched by a resource's
 * `created_by` or `interviewer_id` field equalling the user's auth id).
 * Admins bypass ownership checks.
 *
 * Pass a function that returns the owner ID from the resource.
 * If the check fails, responds 403 and returns false.
 */
export function requireOwnership(
  getOwnerId: (req: Request) => string | null | Promise<string | null>,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const user = req.authUser;
    if (!user) {
      res.status(403).json(forbiddenBody());
      return;
    }

    // Admins bypass ownership check
    if (user.appRole === 'admin') {
      next();
      return;
    }

    // Interviewers must own the resource
    if (user.appRole === 'interviewer') {
      try {
        const ownerId = await getOwnerId(req);
        if (!ownerId || ownerId !== user.id) {
          res.status(403).json(forbiddenBody());
          return;
        }
        next();
        return;
      } catch {
        res.status(403).json(forbiddenBody());
        return;
      }
    }

    // Viewers should not reach here if viewerReadOnly is in chain
    res.status(403).json(forbiddenBody());
  };
}
