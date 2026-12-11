/**
 * routes/funnel.ts — the recruiter-facing read of the screening funnel.
 *
 * Same aggregation as `GET /api/admin/funnel/summary` (both call
 * `loadFunnelSummary`), exposed at interviewer-and-above so the recruiter
 * dashboard and the HR head can see the KPIs without an admin account.
 *
 * WHY A SEPARATE ROUTER rather than relaxing the admin one: `adminRouter` puts
 * `requireAdmin` at the router boundary, which is a single, auditable statement
 * that everything beneath it is admin-only. Punching a per-route exception
 * through that boundary is how such a guarantee quietly stops being true — the
 * next route added under it inherits an assumption that no longer holds. A
 * second router keeps the admin boundary absolute and states this route's own
 * gate explicitly.
 *
 * SAFE TO WIDEN because of what the payload is, not merely who asks for it:
 * the response is counts, ISO days and derived ratios read from the
 * `funnel_stage_daily` rollup. No name, phone, email, transcript, résumé text
 * or candidate id crosses this boundary — the rollup has no column that could
 * carry one. `role_id` is nulled during per-day aggregation, and the job
 * rollup's `job_mapping_id` never reaches a series row. `breakdown=role` adds
 * per-role TOTALS (role ids and counts, no series) for the roles the caller
 * sees in GET /api/roles: an interviewer only the roles they own.
 *
 * KNOWN GAP, unchanged here: the unfiltered totals and a `role_id` read have no
 * owner check (any interviewer may ask for any role id); that predates M045.
 *
 * M045 S6 refresh on view: with `FUNNEL_ROLLUP_MODE=diff` the roll-up is
 * brought up to date first when this process has not checked it for a minute
 * (lib/funnel/refresh.ts: single-flight, at most 2 s waited, never an error).
 * In the default `rebuild` mode nothing runs before the read, as before.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { validateQuery } from '../lib/validation.js';
import { screeningFunnelSummaryQuerySchema } from '../schemas/funnel.js';
import { loadFunnelSummary } from '../lib/funnel/summary.js';
import { getFunnelRefresher } from '../lib/funnel/refresh.js';
import { env } from '../lib/env.js';

export const funnelRouter = Router();

/**
 * GET /api/funnel/summary?from&to&(role_id|job_id)&breakdown=role
 * Topline funnel over a date window (default trailing 30d), the derived
 * stage-to-stage conversions, and the per-day series for the trend charts;
 * with `breakdown=role`, also the window's totals per role.
 * Empty until the rollup has been refreshed at least once.
 */
funnelRouter.get(
  '/summary',
  requireRole('interviewer'),
  validateQuery(screeningFunnelSummaryQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const refresher = getFunnelRefresher();
      // Never throws, and a no-op in the default mode.
      await refresher.ensureFresh();
      const summary = await loadFunnelSummary(supabase, {
        from: req.query.from as string | undefined,
        to: req.query.to as string | undefined,
        roleId: req.query.role_id as string | undefined,
        // An Ashby job (0162): read from the job rollup; never with role_id
        // (the schema answers that 400 before this runs).
        jobId: req.query.job_id as string | undefined,
        // Per-day latency percentiles are not aggregated on a role- or
        // job-filtered day and can describe a single candidate. Admin keeps them.
        omitTimings: true,
        refreshWindowDays: env.funnelRollupWindowDays,
        verifiedAt: refresher.verifiedAt(),
        ...(req.query.breakdown === 'role'
          ? {
              breakdown: 'role' as const,
              // The breakdown lists roles, so it lists only those the caller
              // sees in GET /api/roles: an interviewer their own, an admin
              // every one. (The totals and a role_id read are unchanged.)
              breakdownOwnerId: req.authUser?.appRole === 'interviewer' ? req.authUser.id : null,
            }
          : {}),
      });
      res.json(summary);
    } catch {
      // Sanitized: never surface a driver message to a non-admin caller.
      next(new Error('failed to load funnel summary'));
    }
  },
);
