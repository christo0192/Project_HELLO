import { z } from 'zod';
import { zod3Int } from '../lib/zod-compat.js';
import { uuidSchema } from './common.js';

/** A calendar day, YYYY-MM-DD. */
const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

/** Funnel failure stages (matches v_funnel_failures.stage). */
export const FUNNEL_FAILURE_STAGES = [
  'resume_parse',
  'dial',
  'recording',
  'call',
  'scoring',
] as const;

/** Furthest funnel stages (matches v_funnel_candidate.furthest_stage). */
export const FUNNEL_STAGES = [
  'parsed',
  'dialed',
  'connected',
  'consent_passed',
  'answered',
  'scored',
  'qualified',
  'reference_check',
] as const;

/**
 * GET /api/funnel/summary and GET /api/admin/funnel/summary — bounded date
 * window + an optional role OR Ashby job filter. Dates are optional; the
 * handler defaults to a trailing 30-day window. `job_id` is an
 * `ashby_job_mappings.id` (0162 reads the job rollup for it); it cannot be
 * combined with `role_id`, which is answered 400 like any invalid query.
 */
export const funnelSummaryQuerySchema = z
  .object({
    from: dayString.optional(),
    to: dayString.optional(),
    role_id: uuidSchema.optional(),
    job_id: uuidSchema.optional(),
  })
  .strict()
  .refine((v) => !(v.role_id && v.job_id), {
    message: 'filter by role_id or by job_id, not both',
    path: ['job_id'],
  });

export type FunnelSummaryQueryInput = z.infer<typeof funnelSummaryQuerySchema>;

/**
 * GET /api/funnel/summary (interviewer and above) — the admin query above plus
 * M045 S6's `breakdown=role`: the same summary, and `by_role`, the window's
 * totals per role, in ONE request (the Candidates page's "Pipeline by role"
 * panel asked once per role). Not with `job_id`: the job rollup has no role.
 * The admin route keeps the schema above, so it still refuses `breakdown`.
 */
export const screeningFunnelSummaryQuerySchema = z
  .object({
    from: dayString.optional(),
    to: dayString.optional(),
    role_id: uuidSchema.optional(),
    job_id: uuidSchema.optional(),
    breakdown: z.enum(['role']).optional(),
  })
  .strict()
  .refine((v) => !(v.role_id && v.job_id), {
    message: 'filter by role_id or by job_id, not both',
    path: ['job_id'],
  })
  .refine((v) => !(v.breakdown && v.job_id), {
    message: 'the role breakdown reads the role rollup; it cannot be combined with job_id',
    path: ['breakdown'],
  });

/** GET /api/admin/funnel/failures — optional window + stage filter + bounded page. */
export const funnelFailuresQuerySchema = z
  .object({
    from: dayString.optional(),
    to: dayString.optional(),
    stage: z.enum(FUNNEL_FAILURE_STAGES).optional(),
    limit: z.coerce.number().check(zod3Int()).min(1).max(200).optional().default(100),
  })
  .strict();

export type FunnelFailuresQueryInput = z.infer<typeof funnelFailuresQuerySchema>;

/** GET /api/admin/funnel/candidates — drill-down filters + bounded pagination. */
export const funnelCandidatesQuerySchema = z
  .object({
    role_id: uuidSchema.optional(),
    furthest_stage: z.enum(FUNNEL_STAGES).optional(),
    // drop_reason can be a dynamic outcome_class (no_answer/busy/...), so bound
    // it as a short stable code rather than a closed enum.
    drop_reason: z.string().regex(/^[a-z0-9_.:-]{1,64}$/).optional(),
    limit: z.coerce.number().check(zod3Int()).min(1).max(100).optional().default(50),
    offset: z.coerce.number().check(zod3Int()).min(0).max(10_000).optional().default(0),
  })
  .strict();

export type FunnelCandidatesQueryInput = z.infer<typeof funnelCandidatesQuerySchema>;

/** POST /api/admin/funnel/refresh — bounded trailing window (days). */
export const funnelRefreshSchema = z
  .object({
    window_days: z.number().check(zod3Int()).min(1).max(3650).optional().default(30),
  })
  .strict();

export type FunnelRefreshInput = z.infer<typeof funnelRefreshSchema>;
