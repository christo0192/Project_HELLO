/**
 * Calibration (0206) and the TA feedback worker's status (0205).
 *
 *   GET /api/calibration/rows                     a page: bot verdict vs TA decision per candidate
 *   GET /api/calibration/facets                   counts by agreement x bot x TA (job filter)
 *   GET /api/calibration/applications/:linkId     one application: reasons, stage path, TA cards, notes
 *   GET /api/candidates/:id/ta-feedback           the candidate page's short TA feedback section
 *   GET /api/integrations/ashby/mission-control/ta-feedback/status   the worker's health, admin only
 *
 * WHO: the three calibration routes serve only the Calibration page, which is hidden from interviewers
 * (owner 2026-12-22): admin only, everyone else 403. The candidate page's TA feedback section is admin and
 * interviewer, any candidate (lib/candidate-scope.ts); role viewer 403; shared view-only links never
 * (the shared-viewer gate denies every path not on its list, and these are not on it; each route also
 * refuses a shared principal itself).
 *
 * SWITCHES: CALIBRATION_PAGE=on, else the four calibration routes answer 404 `calibration_disabled`.
 * The status route is not behind it (it is the worker's, and counts only). While the list facts cannot
 * answer (lib/calibration.ts calibrationSource, CHALLENGE M10) they answer 503
 * `calibration_source_unavailable`.
 *
 * PRIVACY: the detail and the candidate section carry staff free text about a candidate. Answers are
 * `Cache-Control: no-store`; nothing of a body is ever logged; the audit rows (detail, candidate
 * section, status) carry counts only.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { recordAudit } from '../lib/audit.js';
import { candidateScope } from '../lib/candidate-scope.js';
import { hasRoleAtLeast, type AppRole } from '../lib/rbac.js';
import { supabase } from '../lib/supabase.js';
import {
  CALIBRATION_AGREEMENTS,
  CALIBRATION_BOT,
  CALIBRATION_DEFAULT_PAGE_SIZE,
  CALIBRATION_MAX_PAGE_SIZE,
  CALIBRATION_TA,
  calibrationPageEnabled,
  calibrationSource,
  createSupabaseCalibrationStore,
  type CalibrationStore,
} from '../lib/calibration.js';
import { loadAshbyTaFeedbackConfig, type AshbyTaFeedbackConfig } from '../integrations/ashby/config.js';
import { createTaFeedbackStore, type TaFeedbackStore } from '../integrations/ashby/ta-feedback-worker.js';
// The worker's two Meet ids, for the status route: the Meet config module owns every Meet variable.
import { readR1MeetAshbyIds } from '../lib/r1/meet/config.js';

export interface CalibrationRouterDeps {
  store?: CalibrationStore;
  /** CALIBRATION_PAGE, read per request. */
  pageEnabled?: () => boolean;
  /** The list facts' readiness and version (M10), read per request. */
  source?: () => { ok: boolean; factsVersion: number };
  /** The worker's health reads (status route). */
  taFeedbackStore?: Pick<TaFeedbackStore, 'health'>;
  taFeedbackConfig?: () => AshbyTaFeedbackConfig;
  now?: () => Date;
}

type ErrorCode =
  | 'calibration_disabled' | 'forbidden' | 'invalid_filter' | 'calibration_source_unavailable' | 'not_found'
  | 'calibration_read_error' | 'mission_control_read_error';

function fail(res: Response, status: number, error: ErrorCode): void {
  res.set('Cache-Control', 'no-store');
  res.status(status).json({ ok: false, error });
}

function staffAtLeast(minRole: AppRole) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    if (!user || user.shared === true || !hasRoleAtLeast(user.appRole, minRole)) {
      fail(res, 403, 'forbidden');
      return;
    }
    next();
  };
}

const uuid = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
const listOf = <T extends string>(values: readonly [T, ...T[]]) => z.string().max(64).transform((s, ctx) => {
  const parts = s.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > values.length || new Set(parts).size !== parts.length
    || !parts.every((p) => (values as readonly string[]).includes(p))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid list' });
    return z.NEVER;
  }
  return parts as T[];
});
const positive = (max: number) => z.string().regex(/^[1-9][0-9]{0,5}$/).transform(Number).refine((n) => n <= max);

const rowsQuery = z.object({
  job: uuid.optional(),
  agreement: z.enum(['all', ...CALIBRATION_AGREEMENTS]).optional(),
  bot: listOf(CALIBRATION_BOT).optional(),
  ta: listOf(CALIBRATION_TA).optional(),
  page: positive(10_000).optional(),
  page_size: positive(CALIBRATION_MAX_PAGE_SIZE).optional(),
}).strict();

const facetsQuery = z.object({ job: uuid.optional() }).strict();

/** One value per key: a repeated query parameter is refused. */
function single(query: Request['query']): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (typeof value !== 'string') return null;
    out[key] = value;
  }
  return out;
}

export function createCalibrationRouters(deps: CalibrationRouterDeps = {}): {
  calibration: Router;
  candidates: Router;
  missionControl: Router;
} {
  let cached: CalibrationStore | null = null;
  const store = (): CalibrationStore => deps.store ?? (cached ??= createSupabaseCalibrationStore(supabase as never));
  let taCached: Pick<TaFeedbackStore, 'health'> | null = null;
  const taStore = (): Pick<TaFeedbackStore, 'health'> => deps.taFeedbackStore ?? (taCached ??= createTaFeedbackStore(supabase as never));
  const pageEnabled = deps.pageEnabled ?? (() => calibrationPageEnabled());
  const source = deps.source ?? calibrationSource;
  const taConfig = deps.taFeedbackConfig ?? (() => loadAshbyTaFeedbackConfig(process.env, readR1MeetAshbyIds()));
  const now = deps.now ?? (() => new Date());

  const gate = (req: Request, res: Response, next: NextFunction): void => {
    if (!pageEnabled()) { fail(res, 404, 'calibration_disabled'); return; }
    next();
  };
  const ownerOf = (req: Request): string | null => {
    const scope = candidateScope(req.authUser ? { id: req.authUser.id, appRole: req.authUser.appRole } : null);
    return scope.kind === 'owner' ? scope.ownerId : null;
  };

  const calibration = Router();
  calibration.use(gate, staffAtLeast('admin'));

  calibration.get('/rows', async (req: Request, res: Response) => {
    const raw = single(req.query);
    const parsed = raw ? rowsQuery.safeParse(raw) : null;
    if (!parsed?.success) { fail(res, 400, 'invalid_filter'); return; }
    const src = source();
    if (!src.ok) { fail(res, 503, 'calibration_source_unavailable'); return; }
    const q = parsed.data;
    const pageSize = q.page_size ?? CALIBRATION_DEFAULT_PAGE_SIZE;
    const page = q.page ?? 1;
    try {
      const answer = await store().rows({
        ownerId: ownerOf(req),
        factsVersion: src.factsVersion,
        jobMappingId: q.job?.toLowerCase() ?? null,
        agreement: q.agreement === undefined || q.agreement === 'all' ? null : q.agreement,
        bot: q.bot ?? [],
        ta: q.ta ?? [],
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      if (answer.staleRows > 0) { fail(res, 503, 'calibration_source_unavailable'); return; }
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, total: answer.total, page, page_size: pageSize, rows: answer.rows });
    } catch {
      fail(res, 500, 'calibration_read_error');
    }
  });

  calibration.get('/facets', async (req: Request, res: Response) => {
    const raw = single(req.query);
    const parsed = raw ? facetsQuery.safeParse(raw) : null;
    if (!parsed?.success) { fail(res, 400, 'invalid_filter'); return; }
    const src = source();
    if (!src.ok) { fail(res, 503, 'calibration_source_unavailable'); return; }
    try {
      const answer = await store().facets({ ownerId: ownerOf(req), factsVersion: src.factsVersion, jobMappingId: parsed.data.job?.toLowerCase() ?? null });
      if (answer.staleRows > 0) { fail(res, 503, 'calibration_source_unavailable'); return; }
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, total: answer.total, by: answer.by });
    } catch {
      fail(res, 500, 'calibration_read_error');
    }
  });

  calibration.get('/applications/:linkId', async (req: Request, res: Response) => {
    const id = uuid.safeParse(req.params.linkId);
    if (!id.success) { fail(res, 404, 'not_found'); return; }
    const src = source();
    if (!src.ok) { fail(res, 503, 'calibration_source_unavailable'); return; }
    try {
      const detail = await store().detail({ linkId: id.data.toLowerCase(), ownerId: ownerOf(req), factsVersion: src.factsVersion });
      if (!detail) { fail(res, 404, 'not_found'); return; }
      await recordAudit(req, 'resource.read', 200, {
        metadata: { resource: 'calibration_detail', cards: detail.cards.length, notes: detail.notes.length },
      });
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, application: detail });
    } catch {
      fail(res, 500, 'calibration_read_error');
    }
  });

  const candidates = Router();
  candidates.get('/:id/ta-feedback', gate, staffAtLeast('interviewer'), async (req: Request, res: Response) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) { fail(res, 404, 'not_found'); return; }
    const src = source();
    if (!src.ok) { fail(res, 503, 'calibration_source_unavailable'); return; }
    try {
      const answer = await store().candidate({ candidateId: id.data.toLowerCase(), ownerId: ownerOf(req), factsVersion: src.factsVersion });
      if (answer.staleRows > 0) { fail(res, 503, 'calibration_source_unavailable'); return; }
      if (answer.items.length > 0) {
        await recordAudit(req, 'resource.read', 200, {
          metadata: {
            resource: 'candidate_ta_feedback',
            applications: answer.items.length,
            cards: answer.items.reduce((n, d) => n + d.cards.length, 0),
            notes: answer.items.reduce((n, d) => n + d.notes.length, 0),
          },
        });
      }
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, items: answer.items });
    } catch {
      fail(res, 500, 'calibration_read_error');
    }
  });

  const missionControl = Router();
  missionControl.get('/ta-feedback/status', staffAtLeast('admin'), async (req: Request, res: Response) => {
    try {
      const config = taConfig();
      const health = await taStore().health(now().toISOString());
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'ashby_ta_feedback_status',
          covered_links: health.coveredLinks,
          read: health.read,
          worker_enabled: config.enabled,
        },
      });
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        worker: {
          enabled: config.enabled,
          maxLinks: config.maxLinks,
          batchSize: config.batchSize,
          minCallIntervalMs: config.minCallIntervalMs,
          notes: config.notes,
          privateNotes: config.privateNotes,
          dexUserConfigured: config.dexUserId !== null,
        },
        health,
      });
    } catch {
      fail(res, 500, 'mission_control_read_error');
    }
  });

  return { calibration, candidates, missionControl };
}

const production = createCalibrationRouters();
/** Production routers: mounted in app.ts. */
export const calibrationRouter = production.calibration;
export const calibrationCandidateRouter = production.candidates;
export const taFeedbackStatusRouter = production.missionControl;
