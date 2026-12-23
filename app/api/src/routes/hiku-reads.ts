/**
 * Ask Hiku reads (owner ruling R69): the two routes behind `db.query` and `ashby.read`, under /api/hiku.
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the same
 * visibility gate (anyone Hiku is not visible to gets the same 404 as a missing path), with their own rate
 * bucket in app.ts. Each route also answers 404 while its switch is off and to anyone but an ADMIN or Ask
 * Hiku's own call for an interviewer (a one-use ticket, lib/hiku-ticket.ts): an interviewer calling it
 * directly, and any viewer, never gets it. The role is resolved by the sign-in check on every call.
 *
 *   POST /reads/db-query   { from, select, ... }  one STRUCTURED query over the hiku_read views (never SQL;
 *                                                  lib/hiku/reads/query.ts) (HIKU_DB_QUERY_ENABLED)
 *   POST /reads/ashby      { op, ... } one Ashby read from the closed list (HIKU_ASHBY_READ_ENABLED)
 *
 * Answers 200 `{ ok: true, ... }` or 200 `{ ok: false, code, reason?, permission? }` for a refusal the
 * model can act on (a refused statement, a budget, a missing Ashby permission), 400 for a malformed body.
 * Daily budgets per user and IST day: HIKU_DB_QUERY_DAILY_LIMIT queries, HIKU_ASHBY_READ_DAILY_LIMIT
 * Ashby reads, counted from the tool-call record AND by the route itself on this machine (review NIT: a call
 * that did not come from a tool is counted too). Nothing here logs the statement, a row or an answer.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { createLogger } from '../lib/logger.js';
import { passesRoleGate } from '../lib/rbac.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { hikuAshbyReadArgs } from '../lib/hiku/reads/ashby-reader.js';
import { hikuQuerySpec } from '../lib/hiku/reads/query.js';

const log = createLogger('hiku');

export const HIKU_DB_QUERY_DAILY_LIMIT = 100;
export const HIKU_ASHBY_READ_DAILY_LIMIT = 150;


function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

/** The start of today in India (UTC instant). */
export function istDayStartIso(nowMs: number): string {
  const offset = 330 * 60_000;
  return new Date(Math.floor((nowMs + offset) / 86_400_000) * 86_400_000 - offset).toISOString();
}

export function createHikuReadsRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();
  /** The route's own count per user, tool and IST day on this machine. */
  const counts = new Map<string, number>();
  const countHere = (userId: string, tool: string): number => {
    const key = `${istDayStartIso(rt.clock())}|${userId}|${tool}`;
    if (counts.size > 10_000) counts.clear();
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n;
  };

  router.use('/reads', (req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser) || !passesRoleGate(req, 'admin')) {
      notFound(res);
      return;
    }
    next();
  });

  /** False (and the answer sent) when the user's budget for `tool` today is spent or cannot be read. */
  async function withinBudget(req: Request, res: Response, tool: string, limit: number): Promise<boolean> {
    try {
      const here = countHere(req.authUser!.id, tool);
      const used = await rt.reads.countCallsSince(req.authUser!.id, tool, istDayStartIso(rt.clock()));
      if (used > limit || here > limit) {
        res.json({ ok: false, code: 'daily_budget' });
        return false;
      }
      return true;
    } catch {
      res.json({ ok: false, code: 'budget_unreadable' });
      return false;
    }
  }

  router.post('/reads/db-query', async (req: Request, res: Response) => {
    if (!rt.config.capabilities.db_query) {
      notFound(res);
      return;
    }
    const body = hikuQuerySpec.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: 'invalid_body' } });
      return;
    }
    try {
      const db = rt.reads.db;
      if (!db) {
        res.json({ ok: false, code: 'db_unavailable' });
        return;
      }
      if (!(await withinBudget(req, res, 'db.query', HIKU_DB_QUERY_DAILY_LIMIT))) return;
      res.json(await db.query(body.data));
    } catch {
      log.warn('unknown_event', { error_category: 'hiku_db_query_failed' });
      if (!res.headersSent) res.json({ ok: false, code: 'db_unavailable' });
    }
  });

  router.post('/reads/ashby', async (req: Request, res: Response) => {
    if (!rt.config.capabilities.ashby_read) {
      notFound(res);
      return;
    }
    const body = hikuAshbyReadArgs.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: 'invalid_body' } });
      return;
    }
    try {
      const reader = rt.reads.ashby();
      if (!reader) {
        res.json({ ok: false, code: 'ashby_not_connected' });
        return;
      }
      if (!(await withinBudget(req, res, 'ashby.read', HIKU_ASHBY_READ_DAILY_LIMIT))) return;
      res.json(await reader.read(body.data));
    } catch {
      log.warn('unknown_event', { error_category: 'hiku_ashby_read_failed' });
      if (!res.headersSent) res.json({ ok: false, code: 'ashby_unavailable' });
    }
  });

  return router;
}
