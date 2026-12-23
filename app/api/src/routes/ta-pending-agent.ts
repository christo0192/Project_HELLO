/**
 * The TA-pending assistant (M059): a small chat on the Candidates page that sorts the TA-pending candidates the
 * user may see into High / Medium / Low for the user's request and saves them as three buckets on the user's own
 * account. It changes nothing else: no stage, no Ashby write, no TA decision, no score.
 *
 *   GET  /api/ta-pending-agent                  { enabled, pending, running_run_id, accent }
 *   POST /api/ta-pending-agent/runs             start a run: 202 { run_id }
 *   GET  /api/ta-pending-agent/runs/:id         the run (only for the user who started it; anyone else 404)
 *   POST /api/ta-pending-agent/runs/:id/cancel  stop it (owner only): it ends failed / interrupted, nothing saved
 *
 * Switch: TA_PENDING_AGENT_ENABLED (off = 404 `not_found` on every route, before anything else is read).
 * Staff only (admin or interviewer, never a shared viewer: 403); both work on every candidate, as on the Candidates
 * page (M056: the list's scope, lib/rbac.ts `ownerFilterOf`), and their buckets may hold any of them.
 * Runs live in memory on the one API machine: a restart loses them (GET then answers 404 and the chat says so).
 * Never cached; no request text, transcript, name or model answer is logged.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { forbidden, invalidRequest, isStaffReader, noStore, refuseShared, scopeOwner, unavailable } from '../lib/buckets.js';
import { isTaPendingAgentEnabled } from '../lib/ta-pending-agent/config.js';
import { accentApiMode, accentLensMode } from '../lib/ta-pending-agent/accent-lens.js';
import { cancelRun, countPending, runView, RunStore, startRun, type EngineDeps } from '../lib/ta-pending-agent/engine.js';
import { taAgentRunBody, taAgentRunParams } from '../schemas/ta-pending-agent.js';
import type { CandidateListPrincipal } from '../lib/candidate-list-query.js';

const NOT_FOUND = { error: 'not_found' } as const;

export interface TaPendingAgentRouterOptions {
  deps?: () => EngineDeps;
  store?: RunStore;
}

/** The one process-wide store of runs. */
export const taPendingAgentRuns = new RunStore();

let realDeps: EngineDeps | null = null;
async function defaultDeps(): Promise<EngineDeps> {
  if (!realDeps) realDeps = (await import('../lib/ta-pending-agent/data.js')).createRealEngineDeps();
  return realDeps;
}

const principalOf = (req: Request): CandidateListPrincipal => ({ id: req.authUser!.id, appRole: req.authUser!.appRole });

export function createTaPendingAgentRouter(opts: TaPendingAgentRouterOptions = {}): Router {
  const router = Router();
  const store = opts.store ?? taPendingAgentRuns;
  const deps = async (): Promise<EngineDeps> => (opts.deps ? opts.deps() : defaultDeps());

  router.use(noStore);
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!isTaPendingAgentEnabled()) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (refuseShared(req, res)) return;
    if (!isStaffReader(req)) {
      forbidden(res);
      return;
    }
    next();
  });

  router.get('/', async (req: Request, res: Response) => {
    try {
      const d = await deps();
      const pending = await countPending(d, principalOf(req));
      // `accent` is the configured lens mode, so the panel offers an accent example only when it will be heard.
      const accent = accentApiMode(d.accentLensMode ? d.accentLensMode() : accentLensMode());
      res.status(200).json({ enabled: true, pending, running_run_id: store.runningFor(req.authUser!.id)?.id ?? null, accent });
    } catch {
      unavailable(res);
    }
  });

  router.post('/runs', async (req: Request, res: Response) => {
    const body = taAgentRunBody.safeParse(req.body);
    if (!body.success) return invalidRequest(res);
    try {
      const d = await deps();
      const started = await startRun(store, d, {
        userId: req.authUser!.id,
        principal: principalOf(req),
        scopeOwner: scopeOwner(req),
        request: body.data.request,
      });
      if (started.ok) {
        res.status(202).json({ run_id: started.run.id });
        return;
      }
      if (started.error === 'run_in_progress') {
        res.status(409).json({ error: 'run_in_progress', run_id: started.runId });
        return;
      }
      res.status(started.status).json({ error: started.error });
    } catch {
      unavailable(res);
    }
  });

  router.get('/runs/:id', async (req: Request, res: Response) => {
    const params = taAgentRunParams.safeParse(req.params);
    if (!params.success) return void res.status(404).json(NOT_FOUND);
    const run = store.getFor(params.data.id, req.authUser!.id);
    if (!run) return void res.status(404).json(NOT_FOUND);
    res.status(200).json(runView(run));
  });

  router.post('/runs/:id/cancel', async (req: Request, res: Response) => {
    const params = taAgentRunParams.safeParse(req.params);
    if (!params.success) return void res.status(404).json(NOT_FOUND);
    const run = store.getFor(params.data.id, req.authUser!.id);
    if (!run) return void res.status(404).json(NOT_FOUND);
    cancelRun(run, Date.now());
    res.status(200).json({ ok: true });
  });

  return router;
}

export const taPendingAgentRouter = createTaPendingAgentRouter();
