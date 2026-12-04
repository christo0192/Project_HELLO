/**
 * Phase 9 L2 — /api/me (invariant 7).
 *
 * GET /api/me requires an existing recruiter auth (NOT public — L4 keeps it
 * out of PUBLIC_ROUTES). Returns the current validated JWT email plus the
 * authoritative membership role/active resolved by requireAuth's membership
 * resolver (req.authUser.appRole / req.authUser.active).
 */

import { Router } from 'express';
import { requireRole } from '../lib/rbac.js';
import { legacyBrowserScreeningEnabled } from '../lib/legacy-browser-screening.js';
import type { MeResponse } from '../schemas/me.js';

export const meRouter = Router();

// Any active recruiter (admin/interviewer/viewer) may read their own profile.
meRouter.use(requireRole('viewer'));

meRouter.get('/', (req, res) => {
  const user = req.authUser;
  if (!user) {
    res.status(403).json({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
    return;
  }
  const body: MeResponse = {
    userId: user.id,
    email: user.email ?? null,
    role: user.appRole,
    active: user.active,
    legacyBrowserScreeningEnabled: legacyBrowserScreeningEnabled(),
    // M039: a shared viewer (organisation Google sign-in, no app role) is role `viewer` with this
    // principal; the web renders only the two shared pages for it. Every staff answer says `staff`.
    principal: user.shared === true ? 'shared_viewer' : 'staff',
  };
  res.json(body);
});
