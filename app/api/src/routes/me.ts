/**
 * Phase 9 L2 — /api/me (invariant 7).
 *
 * GET /api/me requires an existing recruiter auth (NOT public — L4 keeps it
 * out of PUBLIC_ROUTES). Returns the current validated JWT email plus the
 * authoritative membership role/active resolved by requireAuth's membership
 * resolver (req.authUser.appRole / req.authUser.active).
 */

import { Router, type Request } from 'express';
import { hasRoleAtLeast, requireRole } from '../lib/rbac.js';
import { legacyBrowserScreeningEnabled } from '../lib/legacy-browser-screening.js';
import type { MeResponse } from '../schemas/me.js';
import { serverCandidateListServing } from './candidate-list.js';
import { calibrationPageEnabled } from '../lib/calibration.js';
import { getR1Config, r1StructuredBuilderEnabled } from '../lib/r1/config.js';

export const meRouter = Router();

function hikuVisible(req: Request): boolean {
  const check = req.app?.locals?.hikuVisibleFor as ((user: Request['authUser']) => boolean) | undefined;
  try {
    return typeof check === 'function' && check(req.authUser) === true;
  } catch {
    return false;
  }
}

// Any active recruiter (admin/interviewer/viewer) may read their own profile.
meRouter.use(requireRole('viewer'));

meRouter.get('/', async (req, res, next) => { try {
  const user = req.authUser;
  if (!user) {
    res.status(403).json({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
    return;
  }
  // Structured Lexy bots (design v3, 3.1 / 3.2, m4): `lexy_bots` is sent only when true, like the flags
  // below, so with R1_STRUCTURED_BUILDER off this answer is byte for byte what it was.
  const body: MeResponse & { lexy_bots?: true } = {
    userId: user.id,
    email: user.email ?? null,
    role: user.appRole,
    active: user.active,
    legacyBrowserScreeningEnabled: legacyBrowserScreeningEnabled(),
    // M039: a shared viewer (organisation Google sign-in, no app role) is role `viewer` with this
    // principal; the web renders only the two shared pages for it. Every staff answer says `staff`.
    principal: user.shared === true ? 'shared_viewer' : 'staff',
    // M045 S10 (design 3d): the web uses the server-side Candidates list, Dashboard numbers and pick only
    // when this is true (CANDIDATE_LIST_MODE=server, read per request, so switching back needs no web
    // deploy; and the read model ready, checked at most once a minute per process). Sent only when true:
    // an absent value means the legacy list, which is also what every older API means. Never for a
    // shared viewer, who cannot call those routes.
    ...(user.shared !== true && (await serverCandidateListServing()) ? { serverCandidateList: true } : {}),
    // M047 (Ask Hiku, dark): sent only when true, like serverCandidateList, so with HIKU_ENABLED unset
    // this answer is byte for byte what it was. True only for a pilot interviewer or admin while Hiku
    // is on (lib/hiku/access.ts); app.ts sets the check only when the Hiku runtime exists.
    ...(hikuVisible(req) ? { hiku: true as const } : {}),
    // 0206 (Calibration, dark): sent only when true, so with CALIBRATION_PAGE unset this answer is byte
    // for byte what it was. True for an interviewer or admin staff member while the page is on.
    ...(user.shared !== true && hasRoleAtLeast(user.appRole, 'interviewer') && calibrationPageEnabled()
      ? { calibration: true as const } : {}),
    // The Agents page's Christy / Lexy control: a staff interviewer or admin while the builder is on.
    ...(user.shared !== true && hasRoleAtLeast(user.appRole, 'interviewer') && r1StructuredBuilderEnabled()
      ? { lexy_bots: true as const } : {}),
    // The sidebar's R1 interviews item. Sent only when true; without it the web asks the R1 list.
    ...(user.shared !== true && getR1Config().enabled ? { r1: true as const } : {}),
  };
  res.json(body);
} catch (e) { next(e); } });
