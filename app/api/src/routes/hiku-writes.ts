/**
 * Ask Hiku writes to Ashby (owner ruling R71) and the change log, under /api/hiku.
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the same
 * visibility gate, for an admin or Ask Hiku's own call for an interviewer (a one-use ticket,
 * lib/hiku-ticket.ts); anyone else, an interviewer calling directly included, gets a missing path's 404.
 *
 *   POST /writes/note/preview  { candidate_id, text, notify }   the card of a note (reads only)
 *   POST /writes/note          { tool_call_id }                 the note of that confirmed card
 *   POST /writes/note/check    { candidate_id, text }           is our note there (the read-back)
 *   POST /writes/move/preview  { application_id, stage_id }     the card of a stage move (reads only)
 *   POST /writes/move          { tool_call_id }                 the move of that confirmed card
 *   POST /writes/move/check    { application_id, stage_id }     is the application in that stage
 *       all six: 404 unless HIKU_ASHBY_WRITE_ENABLED is on.
 *   GET  /changes?actor_id&account&action&from&to&candidate_id&limit   the change log (any switch)
 *   POST /email-draft { candidate_id }   the e-mail draft card's name and Ashby link (HIKU_ASHBY_READ_ENABLED)
 *
 * The two writes take ONLY their tool call id (review M1). The route claims that card's started change-log row
 * once, atomically (confirm.ts wrote it before the handler ran; a replay finds it claimed), loads the pending
 * action (this account's, this tool, confirmed) and writes exactly what the STORED card showed: no body value
 * decides anything. Definite refusals answer `definite` ("nothing was changed"); a write whose outcome is unknown
 * answers 200 with `unknown`. At most 20 writes per account per IST day (counted from the change log; cards
 * that failed count too). Nothing here logs a note's text or a name.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { createLogger } from '../lib/logger.js';
import { passesRoleGate } from '../lib/rbac.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { HIKU_ASHBY_WRITE_LIMITS, hikuWriteRef, noteSha256 } from '../lib/hiku/writes/ashby-writer.js';
import { istDayStartIso } from './hiku-reads.js';
import { canonicalHash } from '../lib/hiku/canonical.js';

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
/** The note tool's STORED args (what the confirmed card was built from). */
const hikuNoteStoredArgs = z.object({ candidate_id: UUID, text: z.string(), notify: z.boolean() }).strict();
/** A write names only its own tool call: everything else comes from the stored, confirmed card (review M1). */
export const writeBody = z.object({ tool_call_id: UUID }).strict();

const changesQuery = z.object({
  actor_id: UUID.optional(),
  action: z.string().regex(/^[a-z][a-z0-9_.]{0,80}$/).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  candidate_id: UUID.optional(),
  /** Part of the account's e-mail (case ignored). */
  account: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(1_000).default(200),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).strict();

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

export function createHikuWritesRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();

  const adminGate = (req: Request, res: Response, next: () => void): void => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser) || !passesRoleGate(req, 'admin')) {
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
   * Refused for certain, nothing was changed: 200 with `definite` (the tool turns it into a failure with
   * status 409, so confirm.ts records a definite failure and the code survives for the log and the model).
   */
  function refused(res: Response, code: string, permission?: string): void {
    res.json({ ok: false, code, definite: true, ...(permission ? { permission } : {}) });
  }

  /** A writer answer as the route's: ok, unknown (200), or a definite refusal (409). */
  function answer(res: Response, out: { ok: true } | { ok: false; code: string; unknown?: boolean; definite?: boolean; permission?: string }): void {
    if (out.ok) return void res.json(out);
    if (out.unknown) return void res.json({ ok: false, code: out.code, unknown: true });
    refused(res, out.code, out.permission);
  }

  /**
   * Review M1: THIS card, claimed once. The started change-log row of exactly this tool call, this account and
   * this tool is claimed atomically (a second request, process or replay finds it claimed); its pending action
   * must be this account's, of this tool, confirmed, with the same preview hash, and (re-check R1) its tool call
   * must already be `executing`: confirm.ts has run its fresh preview and claimed the call, so a request sent
   * straight after the click, before confirm's re-checks, is refused before anything is sent. A row already
   * claimed answers `unknown` (another request may have written: read back), never "nothing changed".
   */
  async function claimCard(req: Request, tool: string, rawToolCallId: string): Promise<
    | { ok: true; args: Record<string, unknown>; preview: Record<string, unknown> }
    | { ok: false; code: string; unknown?: boolean }
  > {
    const userId = req.authUser!.id;
    const toolCallId = rawToolCallId.toLowerCase();
    const used = await usedToday(userId);
    if (used === null) return { ok: false, code: 'budget_unreadable' };
    // This write's own started row is counted: more than the cap means it is over. Cards that failed count too.
    if (used > HIKU_ASHBY_WRITE_LIMITS.perAccountDay) return { ok: false, code: 'daily_write_limit' };
    const row = await rt.changeLog.findCard(toolCallId, userId, tool);
    if (!row) return { ok: false, code: 'not_confirmed' };
    if (row.claimed) return { ok: false, code: 'already_claimed', unknown: true };
    if (row.outcome !== 'started') return { ok: false, code: 'not_confirmed' };
    const loaded = await rt.store.getPendingAction(row.pendingActionId);
    const action = loaded?.action;
    if (!action || action.userId !== userId || action.tool !== tool || action.state !== 'confirmed' || action.toolCallId !== toolCallId) {
      return { ok: false, code: 'not_confirmed' };
    }
    if (loaded?.toolCall?.state !== 'executing') return { ok: false, code: 'not_confirmed' };
    if (canonicalHash(action.preview) !== action.previewHash) return { ok: false, code: 'card_mismatch' };
    const claimed = await rt.changeLog.claim(toolCallId, userId, tool);
    if (claimed !== row.pendingActionId) {
      // Lost the race to another request for the same card: it may have written. Never "nothing changed".
      const again = await rt.changeLog.findCard(toolCallId, userId, tool);
      return again?.claimed ? { ok: false, code: 'already_claimed', unknown: true } : { ok: false, code: 'not_confirmed' };
    }
    return { ok: true, args: action.args, preview: action.preview };
  }

  /**
   * True when this account has a started card of `tool` now (its change-log row, written by confirm.ts before
   * the handler): at the confirm-time re-check of a preview, that row is the card's own and is not counted.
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
    const body = writeBody.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const card = await claimCard(req, 'ashby.add_note', body.data.tool_call_id);
      if (!card.ok) return void (card.unknown ? res.json({ ok: false, code: card.code, unknown: true }) : refused(res, card.code));
      const args = hikuNoteStoredArgs.safeParse(card.args);
      const p = card.preview;
      // Only what the stored card confirms decides: its candidate, its exact note (hash checked) and its notify.
      if (!args.success || typeof p.note_text !== 'string' || noteSha256(p.note_text) !== p.note_sha256
        || p.candidate_id !== args.data.candidate_id.toLowerCase() || p.notify !== args.data.notify) {
        return void refused(res, 'card_mismatch');
      }
      const w = writer(res);
      if (!w) return;
      const out = await w.executeNote({ candidate_id: args.data.candidate_id, note: p.note_text, notify: args.data.notify });
      answer(res, out);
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
    const body = writeBody.safeParse(req.body);
    if (!body.success) return void bad(res);
    try {
      const card = await claimCard(req, 'ashby.move_stage', body.data.tool_call_id);
      if (!card.ok) return void (card.unknown ? res.json({ ok: false, code: card.code, unknown: true }) : refused(res, card.code));
      const args = hikuMoveArgs.safeParse(card.args);
      const p = card.preview;
      if (!args.success || p.application_id !== args.data.application_id.toLowerCase() || p.stage_after_id !== args.data.stage_id.toLowerCase()) {
        return void refused(res, 'card_mismatch');
      }
      const w = writer(res);
      if (!w) return;
      // Review M1b: the move compares the stage, the target and the effect the card showed right before writing.
      const out = await w.executeMove(args.data, { stage_now_id: p.stage_now_id, stage_after_id: p.stage_after_id, effect: p.effect });
      answer(res, out);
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

  /** The e-mail draft card's facts (nothing is sent): on the Ashby reads switch. */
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
        candidateId: q.data.candidate_id, accountContains: q.data.account, limit: q.data.limit, offset: q.data.offset,
      });
      res.json({ data: { changes: rows, more: rows.length >= q.data.limit } });
    } catch {
      log.warn('unknown_event', { error_category: 'hiku_change_log_read_failed' });
      if (!res.headersSent) res.status(503).json({ error: { code: 'change_log_unavailable' } });
    }
  });

  return router;
}
