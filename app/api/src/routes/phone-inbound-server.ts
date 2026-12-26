/**
 * routes/phone-inbound-server.ts: every message of the inbound call server's worker.
 *
 * ONE endpoint, POST /api/internal/phone/inbound-server, `{machine_id, boot_id, event, code?, ok?}`. The answer
 * is `{ok, status, phase, claim, sleep, mode, server_time_ms}`: whether a call holds the machine, whether it
 * may fall asleep, and what time it is here (its own clock may be behind after a pause).
 *
 * AUTH is the worker secret of the other phone worker routes. All worker apps share it, so `machine_id` is
 * the sender's own word: a machine that Fly's list of the inbound app does not name has no row, gets
 * `unknown`, and changes nothing.
 *
 * With no inbound server configured the endpoint answers 503 without touching the database. A database that
 * does not answer is 503 too; the worker simply asks again.
 */
import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { inboundServerRuntime, type InboundServerRuntime } from '../integrations/livekit-phone-inbound/server/runtime.js';
import { WORKER_EVENTS } from '../integrations/livekit-phone-inbound/server/store.js';

const bodySchema = z.object({
  machine_id: z.string().regex(/^[a-z0-9]{6,32}$/),
  boot_id: z.string().regex(/^[0-9a-f-]{8,64}$/),
  event: z.enum(WORKER_EVENTS),
  code: z.string().regex(/^[a-z0-9_]{1,40}$/).nullish(),
  ok: z.boolean().nullish(),
}).strict();

/** The same check as routes/voice-worker.ts and routes/phone-worker.ts. */
function requireWorkerAuth(req: Request, res: Response, next: NextFunction): void {
  const configured = process.env.WORKER_CONTEXT_SECRET;
  if (!configured || configured.length < 32) {
    res.status(503).json({ ok: false, error: 'worker_auth_not_configured' });
    return;
  }
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    res.status(401).json({ ok: false, error: 'authentication_required' });
    return;
  }
  const supplied = Buffer.from(auth.slice(7), 'utf8');
  const expected = Buffer.from(configured, 'utf8');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    res.status(403).json({ ok: false, error: 'access_denied' });
    return;
  }
  next();
}

export function createPhoneInboundServerRouter(deps: {
  runtime?: () => Pick<InboundServerRuntime, 'config' | 'workerPost'>;
  now?: () => number;
} = {}): Router {
  const router = Router();
  const runtime = deps.runtime ?? inboundServerRuntime;
  const now = deps.now ?? Date.now;

  router.post('/', requireWorkerAuth, async (req: Request, res: Response) => {
    try {
      const rt = runtime();
      if (rt.config.app === null) {
        res.status(503).json({ ok: false, error: 'inbound_server_off' });
        return;
      }
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: 'invalid_input' });
        return;
      }
      const { answer, mode } = await rt.workerPost({
        machineId: parsed.data.machine_id,
        bootId: parsed.data.boot_id,
        event: parsed.data.event,
        code: parsed.data.code ?? null,
        ok: parsed.data.ok ?? null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        status: answer.status,
        phase: answer.status === 'ok' ? answer.phase : null,
        claim: answer.status === 'ok' ? answer.claim : null,
        sleep: answer.status === 'ok' && answer.sleep,
        mode,
        server_time_ms: now(),
      });
    } catch {
      if (!res.headersSent) res.status(503).json({ ok: false, error: 'inbound_server_unavailable' });
    }
  });

  return router;
}

export const phoneInboundServerRouter = createPhoneInboundServerRouter();
