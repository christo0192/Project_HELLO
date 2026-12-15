/**
 * Ask Hiku writes to Ashby (owner ruling R71) and the change log, under /api/hiku.
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the same
 * visibility gate, admins only (anyone else gets the same 404 as a missing path).
 *
 *   POST /writes/note/preview  { candidate_id, text, notify }   the card of a note (reads only)
 *   POST /writes/note          { candidate_id, text, notify }   the note itself (after Confirm)
 *   POST /writes/note/check    { candidate_id, text }           is our note there (the read-back)
 *   POST /writes/move/preview  { application_id, stage_id }     the card of a stage move (reads only)
 *   POST /writes/move          { application_id, stage_id }     the move itself (after Confirm)
 *   POST /writes/move/check    { application_id, stage_id }     is the application in that stage
 *       all six: 404 unless HIKU_ASHBY_WRITE_ENABLED is on.
 *   GET  /changes?actor_id&account&action&from&to&candidate_id&limit   the change log (any switch; admins only)
 *   POST /email-draft { candidate_id }   the e-mail draft card's name and Ashby link (HIKU_ASHBY_READ_ENABLED)
 *
 * The two writes run ONLY when the request carries the confirming account's own session AND a started
 * change-log row for a confirmed card of this tool by this account exists (confirm.ts writes it before the
 * handler runs): a direct call without a confirmed card is refused. At most 20 writes per account per IST
 * day (counted from the change log). Nothing here logs a note's text or a name.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { createLogger } from '../lib/logger.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { HIKU_ASHBY_WRITE_LIMITS, hikuWriteRef } from '../lib/hiku/writes/ashby-writer.js';
import { istDayStartIso } from './hiku-reads.js';

const log = createLogger('hiku');

/** The two Hiku tools that write to Ashby (the daily cap counts both). */
export const HIKU_ASHBY_WRITE_TOOLS = Object.freeze(['ashby.add_note', 'ashby.move_stage'] as const);

const UUID = z.string().uuid();
export const hikuNoteArgs = z.object({
  candidate_id: UUID,
  text: z.string().trim().min(1).max(HIKU_ASHBY_WRITE_LIMITS.noteMax),
  notify: z.boolean().default(false),
  conversation_id: UUID,
}).strict();
export const hikuNoteCheckArgs = z.object({ candidate_id: UUID, text: z.string().trim().min(1).max(HIKU_ASHBY_WRITE_LIMITS.noteMax), conversation_id: UUID }).strict();
export const hikuMoveArgs = z.object({ application_id: UUID, stage_id: UUID }).strict();

const changesQuery = z.object({
  actor_id: UUID.optional(),
  action: z.string().regex(/^[a-z][a-z0-9_.]{0,80}$/).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  candidate_id: UUID.optional(),
  /** Part of the account's e-mail (case ignored). */
  account: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(1_000).default(200),
}).strict();

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

export function createHikuWritesRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();

  const adminGate = (req: Request, res: Response, next: () => void): void => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser) || req.authUser?.appRole !== 'admin') {
      notFound(res);
      return;
    }
    next();
  };
  router.use('/changes', adminGate);
  router.use('/email-draft', adminGate);
  router.use('/writes', adminGate);
  router.use('/writes', (_req, res, next) => {
    if (!rt.config.capabilities.ashby_write) {
      notFound(res);
      return;
    }
    next();
  });

  /** Writes this account made today (started rows included): null when it cannot be read. */
  async function usedToday(userId: string): Promise<number | null> {
    try {
      return await rt.changeLog.countSince(userId, HIKU_ASHBY_WRITE_TOOLS, istDayStartIso(rt.clock()));
    } catch {
      return null;
    }
  }

  /**
   * True when this account has a confirmed card of `tool` running now: its started change-log row, written by
   * confirm.ts after the click and before the handler. A write without one is refused.
   */
  async function confirmedNow(userId: string, tool: string): Promise<boolean> {
    try {
      const rows = await rt.changeLog.list({ actorId: userId, action: tool, fromIso: new Date(rt.clock() - 5 * 60_000).toISOString(), limit: 20 });
      return rows.some((r) => r.source === 'confirm' && r.outcome === 'started');
    } catch {
      return false;
    }
  }

  const writer = (res: Response) => {
    const w = rt.writes.ashby();
    if (!w) res.json({ ok: false, code: 'ashby_not_connected' });
    return w;
  };
  const failed = (res: Response, category: string) => {
    log.warn('unknown_event', { error_category: category });
    if (!res.headersSent) res.json({ ok: false, code: 'ashby_unavailable' });
  };
  const bad = (res: Response) => res.status(400).json({ error: { code: 'invalid_body' } });

  router.post('/writes/note/preview', async (req, res) => {
    const body = hikuNoteArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const used = await usedToday(req.authUser!.id);
      if (used === null) return void res.json({ ok: false, code: 'budget_unreadable' });
      // At Confirm the card's own started row already exists (confirm.ts writes it before the re-check).
      const own = (await confirmedNow(req.authUser!.id, 'ashby.add_note')) ? 1 : 0;
      if (used - own >= HIKU_ASHBY_WRITE_LIMITS.perAccountDay) return void res.json({ ok: false, code: 'daily_write_limit' });
      const w = writer(res);
      if (!w) return;
      const ref = hikuWriteRef(body.data.conversation_id, body.data.candidate_id, body.data.text);
      res.json(await w.previewNote(body.data, { email: req.authUser!.email ?? null }, ref));
    } catch {
      failed(res, 'hiku_ashby_note_preview_failed');
    }
  });

  router.post('/writes/note', async (req, res) => {
    const body = hikuNoteArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      if (!(await confirmedNow(req.authUser!.id, 'ashby.add_note'))) return void res.json({ ok: false, code: 'not_confirmed' });
      const used = await usedToday(req.authUser!.id);
      if (used === null) return void res.json({ ok: false, code: 'budget_unreadable' });
      // This write's own started row is counted: more than the cap means it is over.
      if (used > HIKU_ASHBY_WRITE_LIMITS.perAccountDay) return void res.json({ ok: false, code: 'daily_write_limit' });
      const w = writer(res);
      if (!w) return;
      const ref = hikuWriteRef(body.data.conversation_id, body.data.candidate_id, body.data.text);
      res.json(await w.executeNote(body.data, { email: req.authUser!.email ?? null }, ref));
    } catch {
      // Unknown: the request may have been sent. The read-back settles it.
      log.warn('unknown_event', { error_category: 'hiku_ashby_note_failed' });
      if (!res.headersSent) res.json({ ok: false, code: 'outcome_unknown', unknown: true });
    }
  });

  router.post('/writes/note/check', async (req, res) => {
    const body = hikuNoteCheckArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const w = writer(res);
      if (!w) return;
      const found = await w.readBackNote(body.data, hikuWriteRef(body.data.conversation_id, body.data.candidate_id, body.data.text));
      res.json({ ok: true, found });
    } catch {
      failed(res, 'hiku_ashby_note_check_failed');
    }
  });

  router.post('/writes/move/preview', async (req, res) => {
    const body = hikuMoveArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const used = await usedToday(req.authUser!.id);
      if (used === null) return void res.json({ ok: false, code: 'budget_unreadable' });
      // At Confirm the card's own started row already exists (confirm.ts writes it before the re-check).
      const own = (await confirmedNow(req.authUser!.id, 'ashby.move_stage')) ? 1 : 0;
      if (used - own >= HIKU_ASHBY_WRITE_LIMITS.perAccountDay) return void res.json({ ok: false, code: 'daily_write_limit' });
      const w = writer(res);
      if (!w) return;
      res.json(await w.previewMove(body.data));
    } catch {
      failed(res, 'hiku_ashby_move_preview_failed');
    }
  });

  router.post('/writes/move', async (req, res) => {
    const body = hikuMoveArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      if (!(await confirmedNow(req.authUser!.id, 'ashby.move_stage'))) return void res.json({ ok: false, code: 'not_confirmed' });
      const used = await usedToday(req.authUser!.id);
      if (used === null) return void res.json({ ok: false, code: 'budget_unreadable' });
      if (used > HIKU_ASHBY_WRITE_LIMITS.perAccountDay) return void res.json({ ok: false, code: 'daily_write_limit' });
      const w = writer(res);
      if (!w) return;
      res.json(await w.executeMove(body.data));
    } catch {
      log.warn('unknown_event', { error_category: 'hiku_ashby_move_failed' });
      if (!res.headersSent) res.json({ ok: false, code: 'outcome_unknown', unknown: true });
    }
  });

  router.post('/writes/move/check', async (req, res) => {
    const body = hikuMoveArgs.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const w = writer(res);
      if (!w) return;
      res.json({ ok: true, stage: await w.readBackMove(body.data) });
    } catch {
      failed(res, 'hiku_ashby_move_check_failed');
    }
  });

  /** The e-mail draft card's facts (nothing is sent): on the Ashby reads switch, admins only. */
  router.post('/email-draft', async (req, res) => {
    if (!rt.config.capabilities.ashby_read) return void notFound(res);
    const body = z.object({ candidate_id: UUID }).strict().safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const w = writer(res);
      if (!w) return;
      res.json(await w.emailDraftFacts(body.data.candidate_id));
    } catch {
      failed(res, 'hiku_email_draft_failed');
    }
  });

  router.get('/changes', async (req, res) => {
    const q = changesQuery.safeParse(req.query);
    if (!q.success) return void bad(res);
    try {
      const rows = await rt.changeLog.list({
        actorId: q.data.actor_id, action: q.data.action, fromIso: q.data.from, toIso: q.data.to,
        candidateId: q.data.candidate_id, accountContains: q.data.account, limit: q.data.limit,
      });
      res.json({ data: { changes: rows, more: rows.length >= q.data.limit } });
    } catch {
      log.warn('unknown_event', { error_category: 'hiku_change_log_read_failed' });
      if (!res.headersSent) res.status(503).json({ error: { code: 'change_log_unavailable' } });
    }
  });

  return router;
}
