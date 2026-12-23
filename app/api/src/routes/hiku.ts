/**
 * Ask Hiku: the chat routes under /api/hiku (M047 S3.2; design 3.5, 3.6, 3.8, 3.9, 8.4).
 *
 * Mounted by createApp ONLY when the Hiku runtime exists (HIKU_ENABLED=true and it was built), after
 * the global sign-in check, the shared-viewer choke point and the viewer read-only guard, with its
 * own rate limiters in the limiter section (app.ts). With the switch off nothing under /api/hiku is
 * mounted at all, so every such path gets Express's own 404 having read nothing.
 *
 * Every route here:
 *  - exists only for a user Hiku is visible to: interviewer or admin (D11), in the pilot list
 *    (HIKU_PILOT_USER_IDS), never a shared viewer. Anyone else gets the same 404 as a missing path;
 *  - reaches a chat only when the signed-in user owns it. Another user's chat, a malformed id and a
 *    chat that does not exist answer the same 404 (admins do not read other people's chats);
 *  - answers errors as `{ error: { code, message? } }` with a stable code and, where a person reads
 *    it, the server's fixed wording (never model text, never a database message).
 *
 *   POST /conversations                       create a chat
 *   GET  /conversations                       my chats, most recent first
 *   GET  /conversations/:id                   one chat with its recent messages, active turn, card
 *   PATCH /conversations/:id                  rename my chat { title } (1 to 80 characters)
 *   DELETE /conversations/:id                 delete my chat: it is hidden, never removed (204)
 *   POST /conversations/:id/archive           the same hide as DELETE, kept for older pages (200)
 *   POST /conversations/:id/messages          store a message (or an answer to the chat's choices) and queue a turn (202)
 *   GET  /conversations/:id/events?after=N    long-poll (design 3.8)
 *   GET  /conversations/:id/progress          setup steps (from the database, S6) and the action log
 *   POST /turns/:id/cancel                    stop a turn
 *   GET  /health                              Hiku's own state
 *
 * The confirmation routes (POST /actions/:id/confirm, /actions/:id/decline, /admin/clear-halt) are
 * routes/hiku-actions.ts, mounted next to this router with the same visibility gate (S4).
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { extractBearerToken } from '../lib/auth.js';
import { recordAudit } from '../lib/audit.js';
import { firstNameFromEmail } from '../lib/hiku/access.js';
import { HIKU_CONVERSATION_KINDS, type HikuConversationRecord } from '../lib/hiku/chat-store.js';
import { HIKU_DEFAULT_TITLE, autoTitleFromMessage, cleanRename, isDefaultTitle, oneLine } from '../lib/hiku/chat-title.js';
import { hikuChoicesAnswerSchema, resolveChoicesAnswer } from '../lib/hiku/choices.js';
import { declinePendingForNewMessage } from '../lib/hiku/confirm.js';
import { HIKU_TEXT, queuePositionText } from '../lib/hiku/messages.js';
import { HIKU_PICTURE_NOTICE, HIKU_PICTURE_TEXT, HIKU_PICTURES_ONLY_BODY } from '../lib/hiku/picture-messages.js';
import { HIKU_PICTURES_MESSAGE_MAX_BYTES, HIKU_PICTURES_PER_MESSAGE, picturesCard } from '../lib/hiku/pictures.js';
import { hasBadText } from '../lib/hiku/pg-limits.js';
import { computeProgress, progressForModel, statusLineFor, type HikuProgress } from '../lib/hiku/progress.js';
import type { HikuAgentFacts } from '../lib/hiku/setup-store.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import type { HikuMessage, HikuPendingActionRow, HikuTurn } from '../lib/hiku/store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Messages returned by the chat read and by each poll answer. */
export const HIKU_MESSAGES_PAGE = 50;
export const HIKU_EVENTS_PAGE = 100;
/** Long-poll rules (design 3.8). */
export const HIKU_POLL_HOLD_MS = 20_000;
export const HIKU_POLL_RECHECK_MS = 2_000;
export const HIKU_POLL_COALESCE_MS = 300;
export const HIKU_POLL_RETRY_AFTER_MS = 3_000;

const FINAL_STATES = new Set(['awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled']);

const createConversationSchema = z
  .object({
    kind: z.enum(HIKU_CONVERSATION_KINDS).optional(),
    title: z.string().max(400).optional(),
  })
  .strict();

const postMessageSchema = z
  .object({
    client_message_id: z.string().regex(UUID_RE),
    // Calibration slice 1: with `choices_answer` the server writes the text itself (the answer in plain words).
    text: z.string().max(8_000).optional(),
    choices_answer: hikuChoicesAnswerSchema.optional(),
    // M047 pasted pictures: ids of pictures uploaded to this chat (routes/hiku-pictures.ts), in the order shown.
    picture_ids: z.array(z.string().regex(UUID_RE)).max(HIKU_PICTURES_PER_MESSAGE).optional(),
  })
  .strict()
  .refine((m) => (m.choices_answer === undefined ? m.text !== undefined || (m.picture_ids?.length ?? 0) > 0 : m.text === undefined && (m.picture_ids?.length ?? 0) === 0), 'text or choices_answer, not both; pictures with text only');

/** The fixed sentence when the choices were already answered (or a message was typed after them). */
export const CHOICES_SETTLED_TEXT = 'Those choices were already answered. Type your answer instead.';



function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string, message?: string): void {
  res.status(status).json({ error: message ? { code, message } : { code } });
}

function serverError(res: Response): void {
  if (!res.headersSent) fail(res, 500, 'hiku_error');
}

/** A chat title: one line, no control, invisible or lone-surrogate characters, 1 to 120 characters; else the default. */
export function cleanTitle(raw: string | undefined): string {
  if (typeof raw !== 'string') return HIKU_DEFAULT_TITLE;
  // By characters, not UTF-16 halves: the column holds 120 characters and an ellipsis must survive.
  const title = Array.from(oneLine(raw)).slice(0, 120).join('').trim();
  return title === '' ? HIKU_DEFAULT_TITLE : title;
}

/** Chats named in one batch by the catch-up. */
const NAMING_BATCH = 8;
/** The store looks for a chat's first user message among its first messages (chat-store.ts). */
const FIRST_MESSAGE_WINDOW = 4;
/** Chat ids that can never be named, for the life of this process (cleared when it grows past this). */
const UNNAMEABLE_MAX = 5_000;

const renameSchema = z.object({ title: z.string().max(400) }).strict();

/** A chat that is hidden (deleted) is found by nobody: every route answers as for a chat that does not exist. */
function hidden(c: HikuConversationRecord): boolean {
  return c.status !== 'active';
}

/**
 * A chat as the web shows it. S6: `role_id` (the agent the server linked, for "Open in Agents") and
 * `status_line` (server-built from counts and states only, lib/hiku/progress.ts; null with no agent).
 */
export function conversationView(c: HikuConversationRecord, statusLine: string | null = null): Record<string, unknown> {
  return {
    id: c.id, title: c.title, kind: c.kind, status: c.status, created_at: c.createdAt, last_message_at: c.lastMessageAt,
    role_id: c.roleId, status_line: statusLine,
    // S7 follow-up: the chat's digest opt-in, so the page need not guess it.
    digest_opt_in: c.digestOptIn === true,
  };
}

/** The linked agents' facts (S6), or undefined when they could not be read: never fails a request. */
async function agentFactsFor(rt: HikuRuntimeHandle, roleIds: readonly (string | null)[], questions = false): Promise<Map<string, HikuAgentFacts> | undefined> {
  const ids = roleIds.filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return new Map();
  try {
    return await rt.setup.agentFacts(ids, { questions });
  } catch {
    return undefined;
  }
}

function factsOf(map: Map<string, HikuAgentFacts> | undefined, roleId: string | null): HikuAgentFacts | null | undefined {
  if (!roleId) return null;
  if (!map) return undefined;
  return map.get(roleId.toLowerCase()) ?? map.get(roleId) ?? null;
}

/** The chat's setup progress computed from the database for its linked agent (S6, design 3.8). */
export async function progressFor(rt: HikuRuntimeHandle, c: HikuConversationRecord): Promise<HikuProgress> {
  // One chat: its agent's question list is read too (S-8: the chat list never reads them).
  const facts = await agentFactsFor(rt, [c.roleId], true);
  return computeProgress(c.roleId, factsOf(facts, c.roleId));
}

/** Views of chats with their sub-lines, the facts read once for all of them. */
async function conversationViews(rt: HikuRuntimeHandle, list: readonly HikuConversationRecord[]): Promise<Array<Record<string, unknown>>> {
  const facts = await agentFactsFor(rt, list.map((c) => c.roleId));
  return list.map((c) => conversationView(c, statusLineFor(c.roleId, factsOf(facts, c.roleId))));
}

/**
 * A confirmation card as the web shows it (S4, R33): server-built fields only, read from the pending
 * action row (never from model text): the tool's constant action label, the server-computed preview
 * and its hash, the expiry and the action's CURRENT state. `state` is the row's state, except
 * `unknown` for an action that was confirmed, has no result and was decided longer ago than a
 * handler may run (S4 review S4: an outcome nobody could tell yet).
 */
const ACTION_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** The guard's code when a failed action's stored result says `already_done`; null for anything else. */
export function alreadyDoneCode(a: Pick<HikuPendingActionRow, 'state' | 'result'>): string | null {
  if (a.state !== 'failed' || !a.result || typeof a.result !== 'object' || Array.isArray(a.result)) return null;
  const r = a.result as Record<string, unknown>;
  if (r.status !== 'already_done') return null;
  return typeof r.code === 'string' && r.code.length <= 64 && ACTION_CODE_RE.test(r.code) ? r.code : 'already_done';
}

export function pendingActionView(rt: Pick<HikuRuntimeHandle, 'registry' | 'config' | 'clock'>, a: HikuPendingActionRow, storedLabel?: unknown): Record<string, unknown> {
  const def = rt.registry.get(a.tool);
  const label = def && def.class === 'live' ? def.confirmLabel : typeof storedLabel === 'string' ? storedLabel : 'Confirm';
  const decided = a.decidedAt ? Date.parse(a.decidedAt) : Number.NaN;
  const unknown = a.state === 'confirmed' && a.result === null && Number.isFinite(decided) && rt.clock() - decided > rt.config.toolTimeoutMs;
  // S7 follow-up: a confirm that found the thing already done is stored `failed` with the result
  // `{status:'already_done', code}` (lib/hiku/confirm.ts); a reload shows it as such, with its code.
  const done = alreadyDoneCode(a);
  if (done !== null) {
    return { id: a.id, tool: a.tool, label, preview: a.preview, preview_hash: a.previewHash, expires_at: a.expiresAt, state: 'already_done', code: done };
  }
  return { id: a.id, tool: a.tool, label, preview: a.preview, preview_hash: a.previewHash, expires_at: a.expiresAt, state: unknown ? 'unknown' : a.state };
}

export function messageView(m: HikuMessage, actions?: ReadonlyMap<string, HikuPendingActionRow>, rt?: Pick<HikuRuntimeHandle, 'registry' | 'config' | 'clock'>): Record<string, unknown> {
  let card = m.card;
  const actionId = card && card.type === 'confirm' && typeof card.pending_action_id === 'string' ? card.pending_action_id : null;
  const action = actionId ? actions?.get(actionId) : undefined;
  if (card && actionId && action && rt) card = { type: 'confirm', pending_action_id: actionId, ...pendingActionView(rt, action, card.label) };
  return { id: m.id, seq: m.seq, author: m.author, kind: m.kind, body: m.body, card, turn_id: m.turnId, created_at: m.createdAt };
}

/** The pending actions behind the confirmation cards of a page of messages (one batched read, scoped to the chat and its owner). */
async function cardActions(rt: HikuRuntimeHandle, messages: readonly HikuMessage[], scope: { conversationId: string; userId: string }): Promise<Map<string, HikuPendingActionRow>> {
  const ids = messages
    .map((m) => (m.card && m.card.type === 'confirm' && typeof m.card.pending_action_id === 'string' ? m.card.pending_action_id : null))
    .filter((id): id is string => id !== null && UUID_RE.test(id));
  if (ids.length === 0) return new Map();
  const rows = await rt.store.pendingActionsByIds(ids, scope);
  return new Map(rows.map((r) => [r.id, r]));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createHikuRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();
  const unnameable = new Set<string>();
  const rememberUnnameable = (id: string): void => {
    if (unnameable.size >= UNNAMEABLE_MAX) unnameable.clear();
    unnameable.add(id);
  };

  // Visibility first: nothing below reads anything for a user Hiku does not exist for.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  /** The chat named by `:id` when the signed-in user owns it; else a 404 has been sent. */
  async function ownConversation(req: Request, res: Response): Promise<HikuConversationRecord | null> {
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) {
      notFound(res);
      return null;
    }
    const c = await rt.chats.getConversation(id);
    if (!c || c.ownerId !== req.authUser?.id || hidden(c)) {
      notFound(res);
      return null;
    }
    return c;
  }

  /**
   * Name chats that still have the default title from their first user message: the automatic name of a new
   * chat, and a one-time catch-up for chats made before names existed. Fail-open, in batches of
   * NAMING_BATCH (one read and the conditional writes of a batch run together), and only over the chats the
   * caller passes (the page being returned). Returns the records with their titles as they now are.
   *
   * A chat that can never be named is remembered for the life of this process and skipped by the list and
   * chat reads (`force` is the message route, which always tries): its first user message is not within the
   * store's window of first messages, or its first message names nothing (only invisible characters, or
   * the default title itself).
   */
  async function nameUnnamed(list: readonly HikuConversationRecord[], force = false): Promise<HikuConversationRecord[]> {
    const todo = list.filter((c) => c.status === 'active' && c.lastSeq > 0 && isDefaultTitle(c.title) && (force || !unnameable.has(c.id)));
    if (todo.length === 0) return [...list];
    const named = new Map<string, string>();
    for (let at = 0; at < todo.length; at += NAMING_BATCH) {
      const batch = todo.slice(at, at + NAMING_BATCH);
      let firsts: Map<string, string>;
      try {
        firsts = await rt.chats.firstUserTexts(batch.map((c) => c.id));
      } catch {
        continue;
      }
      await Promise.all(batch.map(async (c) => {
        const text = firsts.get(c.id);
        // No user text in the window: it never will be, once the window of first messages is full.
        if (text === undefined) {
          if (c.lastSeq >= FIRST_MESSAGE_WINDOW) rememberUnnameable(c.id);
          return;
        }
        const title = cleanTitle(autoTitleFromMessage(text));
        if (isDefaultTitle(title)) {
          rememberUnnameable(c.id);
          return;
        }
        try {
          // Only while the title is still the default: a name the person typed is never written over.
          if (await rt.chats.setAutoTitle(c.id, c.ownerId, title)) named.set(c.id, title);
          else {
            const now = await rt.chats.getConversation(c.id);
            if (now) named.set(c.id, now.title);
          }
        } catch {
          // the name shows next time
        }
      }));
    }
    return list.map((c) => (named.has(c.id) ? { ...c, title: named.get(c.id) as string } : c));
  }

  /** The status of an active turn: queue position, or the latest in-process status. */
  async function statusOf(turn: HikuTurn): Promise<Record<string, unknown> | null> {
    if (turn.state === 'queued') {
      const position = await rt.store.queuePosition(turn.id);
      return position === null ? null : { kind: 'queued', position, text: queuePositionText(position) };
    }
    if (turn.state !== 'running') return null;
    const latest = rt.events.latestStatus(turn.conversationId);
    if (latest && latest.kind !== 'queued') return { ...latest };
    // Running on another machine (or not yet past its first status): the model is working.
    return { kind: 'thinking' };
  }

  function turnView(turn: HikuTurn): Record<string, unknown> {
    return { id: turn.id, state: turn.state, created_at: turn.createdAt, started_at: turn.startedAt };
  }

  // ── chats ───────────────────────────────────────────────────────────

  router.post('/conversations', async (req, res) => {
    try {
      const parsed = createConversationSchema.safeParse(req.body ?? {});
      if (!parsed.success || hasBadText(parsed.data.title ?? '')) return fail(res, 400, 'invalid_request');
      if ((await rt.chats.countActiveConversations(req.authUser!.id)) >= rt.config.maxActiveConversations) {
        return fail(res, 409, 'too_many_conversations', HIKU_TEXT.tooManyConversations);
      }
      const c = await rt.chats.createConversation({
        ownerId: req.authUser!.id,
        kind: parsed.data.kind ?? 'other',
        title: cleanTitle(parsed.data.title),
      });
      res.status(201).json({ conversation: conversationView(c) });
    } catch {
      serverError(res);
    }
  });

  router.get('/conversations', async (req, res) => {
    try {
      const raw = typeof req.query.limit === 'string' ? req.query.limit : '';
      const limit = /^\d{1,3}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 100 ? Number(raw) : 50;
      const list = await nameUnnamed(await rt.chats.listConversations(req.authUser!.id, limit));
      res.json({ conversations: await conversationViews(rt, list) });
    } catch {
      serverError(res);
    }
  });

  router.get('/conversations/:id', async (req, res) => {
    try {
      const owned = await ownConversation(req, res);
      if (!owned) return;
      const [c] = await nameUnnamed([owned]);
      const [messages, turn, card] = await Promise.all([
        rt.store.listRecentMessages(c.id, HIKU_MESSAGES_PAGE),
        rt.chats.activeTurn(c.id),
        rt.store.getOpenPendingAction(c.id),
      ]);
      const actions = await cardActions(rt, messages, { conversationId: c.id, userId: req.authUser!.id });
      // Reply feedback: this user's thumbs on the replies in this page (fail-open: a failed read draws none).
      const ratings = await rt.feedback
        .ratingsFor(req.authUser!.id, c.id, messages.filter((m) => m.author === 'hiku' && m.kind === 'text').map((m) => m.id))
        .catch(() => new Map<string, { rating: string; note: string | null }>());
      res.json({
        conversation: (await conversationViews(rt, [c]))[0],
        messages: messages.map((m) => ({ ...messageView(m, actions, rt), ...(ratings.has(m.id) ? { rating: ratings.get(m.id)!.rating, rating_note: ratings.get(m.id)!.note } : {}) })),
        has_more: messages.length > 0 && messages[0].seq > 1,
        last_seq: c.lastSeq,
        turn: turn ? { ...turnView(turn), status: await statusOf(turn) } : null,
        pending_action: card && card.userId === req.authUser!.id ? pendingActionView(rt, card) : null,
      });
    } catch {
      serverError(res);
    }
  });

  /**
   * Delete a chat: hide it. The chat row only changes its status; its messages, turns, tool calls and
   * confirmations stay in the database as the record of what Hiku did. Refused (409, a plain sentence) while
   * Hiku is answering in it or a confirmation card is still waiting for a decision.
   */
  async function hideChat(req: Request, res: Response): Promise<HikuConversationRecord | null> {
    const c = await ownConversation(req, res);
    if (!c) return null;
    if (await rt.chats.activeTurn(c.id)) {
      fail(res, 409, 'busy_conversation', HIKU_TEXT.busyConversation);
      return null;
    }
    const userId = req.authUser!.id;
    const card = await rt.store.getOpenPendingAction(c.id);
    if (card && card.userId === userId && Date.parse(card.expiresAt) > rt.clock()) {
      fail(res, 409, 'card_waiting', HIKU_TEXT.cardWaitingConversation);
      return null;
    }
    // A live action the person confirmed that has not reported its outcome: never hide that outcome.
    if ((await rt.store.listConfirmedWithoutResult(c.id, userId)).length > 0) {
      fail(res, 409, 'card_waiting', HIKU_TEXT.actionRunningConversation);
      return null;
    }
    const archived = await rt.chats.archiveConversation(c.id, userId);
    if (!archived) {
      // Hidden (or gone) between the read and the write: it is not found now.
      notFound(res);
      return null;
    }
    // A message may have started a turn between the checks above and the hide (nothing locks the chat):
    // stop it, so nothing keeps working in a chat nobody can see. Best effort, never fails the delete.
    try {
      const late = await rt.chats.activeTurn(c.id);
      if (late) await rt.engine.cancel(late.id);
    } catch {
      // the turn ends on its own at its step limit; the chat stays hidden
    }
    // The continuous engine's stored session for this chat is of no use any more. Best effort.
    try {
      await rt.dropSession(c.id, userId);
    } catch {
      // idle sessions are swept anyway
    }
    return archived;
  }

  router.delete('/conversations/:id', async (req, res) => {
    try {
      if (!(await hideChat(req, res))) return;
      res.status(204).end();
    } catch {
      serverError(res);
    }
  });

  // Kept for a page loaded before "Delete chat" (the same hide, the old answer).
  router.post('/conversations/:id/archive', async (req, res) => {
    try {
      const hiddenChat = await hideChat(req, res);
      if (!hiddenChat) return;
      res.json({ conversation: (await conversationViews(rt, [hiddenChat]))[0] });
    } catch {
      serverError(res);
    }
  });

  router.patch('/conversations/:id', async (req, res) => {
    try {
      // Whose chat first: a stranger gets the same 404 whatever they send.
      const c = await ownConversation(req, res);
      if (!c) return;
      const parsed = renameSchema.safeParse(req.body ?? {});
      const title = parsed.success && !hasBadText(parsed.data.title) ? cleanRename(parsed.data.title) : null;
      if (title === null) return fail(res, 400, 'invalid_request');
      // The default title is what the automatic name may overwrite, so it cannot be chosen.
      if (isDefaultTitle(title)) return fail(res, 400, 'invalid_request', HIKU_TEXT.renameToDefault);
      const renamed = await rt.chats.renameConversation(c.id, req.authUser!.id, title);
      if (!renamed) return notFound(res);
      res.json({ conversation: (await conversationViews(rt, [renamed]))[0] });
    } catch {
      serverError(res);
    }
  });

  // ── messages and turns (design 3.8 step 1) ──────────────────────────

  router.post('/conversations/:id/messages', async (req, res) => {
    try {
      const user = req.authUser!;
      const parsed = postMessageSchema.safeParse(req.body ?? {});
      let text = parsed.success ? (parsed.data.text ?? '').trim() : '';
      const answering = parsed.success ? parsed.data.choices_answer ?? null : null;
      const pictureIds = parsed.success ? (parsed.data.picture_ids ?? []).map((p) => p.toLowerCase()) : [];
      if (!parsed.success || (answering === null && text === '' && pictureIds.length === 0) || new Set(pictureIds).size !== pictureIds.length || hasBadText(text) || (answering !== null && hasBadText(answering))) return fail(res, 400, 'invalid_request');
      const clientMessageId = parsed.data.client_message_id.toLowerCase();
      const c = await ownConversation(req, res);
      if (!c) return;

      // Idempotent on client_message_id: a repost never declines a card or stores a second message.
      const repost = await rt.chats.messageByClientId(c.id, clientMessageId);
      const active = await rt.chats.activeTurn(c.id);
      if (repost) {
        if (active) {
          return res.status(202).json({ status: 'queued', duplicate: true, turn_id: active.id, message: { id: repost.id, seq: repost.seq } });
        }
        if (repost.seq !== c.lastSeq) {
          // Already answered: nothing to do.
          return res.status(200).json({ status: 'duplicate', duplicate: true, turn_id: null, message: { id: repost.id, seq: repost.seq } });
        }
        // The earlier post was stored but never got a turn (busy, or the machine stopped): retry it.
      } else if (active) {
        return fail(res, 409, 'busy_conversation', HIKU_TEXT.busyConversation);
      }

      const turnUser = { id: user.id, role: user.appRole, firstName: firstNameFromEmail(user.email), email: user.email ?? null };
      const admission = await rt.engine.checkTurnAdmission(turnUser);
      if (!admission.ok) return fail(res, 409, admission.code, admission.message);

      let message: { id: string; seq: number; body?: string; card?: Record<string, unknown> } | null = repost ? { id: repost.id, seq: repost.seq } : null;
      let pictureCard: Record<string, unknown> | null = null;
      if (!message) {
        // Calibration slice 1: an answer to choices is stored as an ordinary user message in plain words,
        // with a card that ties it to the question. Refused once the choices are answered or settled.
        let answerCardData: Record<string, unknown> | null = null;
        if (answering) {
          const resolved = await resolveChoicesAnswer(rt.store, c.id, answering, HIKU_MESSAGES_PAGE);
          if (!resolved.ok) {
            return resolved.code === 'choices_settled' ? fail(res, 409, 'choices_settled', CHOICES_SETTLED_TEXT) : fail(res, 400, resolved.code);
          }
          text = resolved.body;
          answerCardData = resolved.card;
        }
        // M047 pasted pictures: this message takes them, in the order given. A picture that is not the caller's, not
        // this chat's or not there reads as not found (a Retry may take pictures an earlier message of the chat carried).
        pictureCard = null;
        if (pictureIds.length > 0) {
          // Off (HIKU_PICTURES_ENABLED): the same sentence a missing table gives; nothing is stored or claimed.
          if (!rt.config.picturesEnabled) return fail(res, 503, 'pictures_unavailable', HIKU_PICTURE_TEXT.unavailable);
          let refs: Awaited<ReturnType<typeof rt.pictures.claim>>;
          try {
            refs = await rt.pictures.claim(pictureIds, user.id, c.id, clientMessageId);
          } catch {
            return fail(res, 503, 'pictures_unavailable', HIKU_PICTURE_TEXT.unavailable);
          }
          if (!refs) return fail(res, 422, 'picture_not_found', HIKU_PICTURE_TEXT.notFound);
          if (refs.reduce((n, r) => n + r.bytes, 0) > HIKU_PICTURES_MESSAGE_MAX_BYTES) {
            await rt.pictures.release(pictureIds, user.id, c.id, clientMessageId).catch(() => undefined);
            return fail(res, 413, 'pictures_too_large', HIKU_PICTURE_TEXT.tooMuch);
          }
          pictureCard = picturesCard(refs);
          if (text === '') text = HIKU_PICTURES_ONLY_BODY;
        }
        // The message is stored FIRST, so a failed append never leaves a card declined for nothing.
        let stored: Awaited<ReturnType<typeof rt.store.appendMessage>>;
        try {
          stored = await rt.store.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: text, ...(answerCardData || pictureCard ? { card: answerCardData ?? pictureCard } : {}), clientMessageId });
        } catch (err) {
          // Let go of the pictures only when no message with this client id was stored (the append may have succeeded
          // although its answer was lost: that message still carries them).
          if (pictureIds.length > 0) {
            const stored = await rt.chats.messageByClientId(c.id, clientMessageId).catch(() => ({ id: 'unknown', seq: 0 }));
            if (!stored) await rt.pictures.release(pictureIds, user.id, c.id, clientMessageId).catch(() => undefined);
          }
          throw err;
        }
        // An answer's words are the server's: the page shows them in place of its preview.
        message = answerCardData ? { id: stored.messageId, seq: stored.seq, body: text, card: answerCardData }
          : pictureCard ? { id: stored.messageId, seq: stored.seq, body: text, card: pictureCard }
            : { id: stored.messageId, seq: stored.seq };
        if (!stored.inserted) {
          // Lost a race with the same post: answer as a repost.
          const now = await rt.chats.activeTurn(c.id);
          return res.status(202).json({ status: now ? 'queued' : 'duplicate', duplicate: true, turn_id: now?.id ?? null, message });
        }
        rt.events.emit(c.id, { type: 'message', seq: stored.seq });
        // Then a pending card is put aside by the new message (design 3.8 step 1): THE one decline path
        // (lib/hiku/confirm.ts, decided_by 'new_message', one notice with the card's constant label).
        // If the decline fails, the message stays and the turn goes ahead: a live proposal against the
        // still-pending card ends the turn with a plain message (pending_card_exists).
        try {
          await declinePendingForNewMessage(
            {
              store: rt.store,
              registry: rt.registry,
              events: rt.events,
              // Design 4 step 6 (S4 review F5): the implicit decline is audited, fail-open.
              onDeclined: (event) => recordAudit(req, 'resource.update', 202, {
                metadata: { resource: 'hiku_action', action_id: event.actionId, tool: event.tool, decision: 'declined', decided_by: 'new_message' },
              }),
            },
            { conversationId: c.id, user: turnUser },
          );
        } catch {
          // keep the message; the turn goes ahead
        }
      }

      const queued = await rt.engine.enqueue({ conversationId: c.id, userId: user.id, trigger: 'message' });
      if (queued.status !== 'queued') {
        if (queued.status === 'not_found') return notFound(res);
        return fail(res, queued.status === 'queue_full' ? 503 : 409, queued.status, queued.message);
      }
      // The older step engine (the rollback path) cannot show a model a picture: one plain sentence, after the message
      // is queued (a repost of a message that never got its turn must not look answered), before any reply.
      if (pictureCard && rt.config.engine !== 'continuous') {
        try {
          const { seq } = await rt.store.appendMessage({ conversationId: c.id, author: 'system', kind: 'notice', body: HIKU_PICTURE_NOTICE.engine, turnId: null });
          rt.events.emit(c.id, { type: 'message', seq });
        } catch {
          // a convenience: the transcript tells the model the pictures were not shown to it
        }
      }
      res.status(202).json({ status: 'queued', duplicate: Boolean(repost), turn_id: queued.turnId, message });
      // The first message names the chat (once; only while it still has the default title). After the
      // answer, beside the turn: nothing waits for it, and a failure only leaves the title for next time.
      if (!repost && isDefaultTitle(c.title)) void nameUnnamed([{ ...c, lastSeq: Math.max(c.lastSeq, 1) }], true).catch(() => undefined);
      // S6: what the model sees as progress, from the database (counts and states only).
      const modelProgress = progressForModel(await progressFor(rt, c).catch(() => computeProgress(c.roleId, undefined)));

      // Fire and forget on this machine; every rejection is caught inside startTurn.
      const token = extractBearerToken(req.headers.authorization) ?? '';
      void rt
        .startTurn({
          turnId: queued.turnId,
          conversationId: c.id,
          user: turnUser,
          session: { token, userId: user.id, clientIp: req.ip ?? null },
          progress: modelProgress,
          chatKind: c.kind,
        })
        .catch(() => undefined);
      // S7 (design 7): today's digest for this chat, as this user, after the answer; it never blocks
      // or fails the message (off unless HIKU_DIGEST_ENABLED and the chat's opt-in).
      if (rt.config.digestEnabled) {
        void rt.prepareDigest({ conversationId: c.id, userId: user.id, session: { token, userId: user.id, clientIp: req.ip ?? null } }).catch(() => undefined);
      }
    } catch {
      serverError(res);
    }
  });

  router.post('/turns/:id/cancel', async (req, res) => {
    try {
      const id = String(req.params.id ?? '');
      if (!UUID_RE.test(id)) return notFound(res);
      const turn = await rt.store.getTurn(id);
      if (!turn || turn.userId !== req.authUser!.id) return notFound(res);
      if (turn.state !== 'queued' && turn.state !== 'running') return fail(res, 409, 'turn_not_active');
      // Here: aborts the step in flight at once. Elsewhere: the flag reaches the turn within a renewal.
      await rt.engine.cancel(id);
      res.status(202).json({ cancel_requested: true, turn_id: id });
    } catch {
      serverError(res);
    }
  });

  // ── long-poll (design 3.8) ──────────────────────────────────────────

  interface Batch {
    messages: HikuMessage[];
    turn: HikuTurn | null;
  }

  async function readBatch(conversationId: string, after: number): Promise<Batch> {
    const [messages, turn] = await Promise.all([
      rt.chats.listMessagesAfter(conversationId, after, HIKU_EVENTS_PAGE),
      rt.chats.activeTurn(conversationId),
    ]);
    return { messages, turn };
  }

  async function answer(after: number, batch: Batch, watchedTurnId: string | null, scope: { conversationId: string; userId: string }): Promise<Record<string, unknown>> {
    const actions = await cardActions(rt, batch.messages, scope);
    const events: Array<Record<string, unknown>> = batch.messages.map((m) => ({ type: 'message', message: messageView(m, actions, rt) }));
    if (batch.turn) {
      const status = await statusOf(batch.turn);
      if (status) events.push({ type: 'status', status });
    }
    if (watchedTurnId && batch.turn?.id !== watchedTurnId) {
      const ended = await rt.store.getTurn(watchedTurnId);
      if (ended && FINAL_STATES.has(ended.state)) events.push({ type: 'turn_end', turn_id: ended.id, state: ended.state });
    }
    const lastSeq = batch.messages.reduce((max, m) => Math.max(max, m.seq), after);
    return {
      events,
      last_seq: lastSeq,
      has_more: batch.messages.length >= HIKU_EVENTS_PAGE,
      turn: batch.turn ? turnView(batch.turn) : null,
      ...(batch.turn ? {} : { idle: true }),
    };
  }

  router.get('/conversations/:id/events', async (req, res) => {
    const userId = req.authUser!.id;
    // Before any await: a client that goes away at any point ends the work at once and never takes
    // (or at once frees) a held-poll slot.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    let held = false;
    let unsubscribe: (() => void) | null = null;
    try {
      const rawAfter = req.query.after;
      const after = rawAfter === undefined ? 0 : typeof rawAfter === 'string' && /^\d{1,15}$/.test(rawAfter) ? Number(rawAfter) : -1;
      if (after < 0) return fail(res, 400, 'invalid_request');
      const c = await ownConversation(req, res);
      if (!c || abort.signal.aborted) return;

      // Subscribe BEFORE the first read, so an event written while that read runs (the turn ending,
      // say) is remembered and wakes the wait at once instead of being lost for 20 s.
      let pendingWake = false;
      let notify: (() => void) | null = null;
      unsubscribe = rt.events.subscribe(c.id, () => {
        pendingWake = true;
        notify?.();
      });
      if (!unsubscribe) return res.json({ events: [], retry_after_ms: HIKU_POLL_RETRY_AFTER_MS });

      const first = await readBatch(c.id, after);
      if (abort.signal.aborted) return;
      if (first.messages.length > 0) return res.json(await answer(after, first, null, { conversationId: c.id, userId }));
      if (!first.turn) return res.json({ events: [], last_seq: after, has_more: false, turn: null, idle: true });
      // Two caps on held polls: per machine (HIKU_POLL_MAX_HELD) and per user (HIKU_POLL_MAX_HELD_PER_USER).
      const mine = rt.polls.byUser.get(userId) ?? 0;
      if (rt.polls.held >= rt.config.pollMaxHeld || mine >= rt.config.pollMaxHeldPerUser) {
        return res.json({ events: [], retry_after_ms: HIKU_POLL_RETRY_AFTER_MS });
      }
      rt.polls.held += 1;
      rt.polls.byUser.set(userId, mine + 1);
      held = true;

      const wait = (ms: number): Promise<'event' | 'timeout' | 'aborted'> => new Promise((resolve) => {
        if (abort.signal.aborted) {
          resolve('aborted');
          return;
        }
        if (pendingWake) {
          pendingWake = false;
          resolve('event');
          return;
        }
        const done = (outcome: 'event' | 'timeout' | 'aborted') => {
          clearTimeout(timer);
          notify = null;
          abort.signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        };
        const onAbort = () => done('aborted');
        const timer = setTimeout(() => done('timeout'), Math.max(0, ms));
        notify = () => {
          pendingWake = false;
          done('event');
        };
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });

      const watched = first.turn.id;
      let local = first.turn.machineId === rt.machineId;
      const deadline = rt.clock() + HIKU_POLL_HOLD_MS;
      let batch: Batch | null = null;
      for (;;) {
        const remaining = deadline - rt.clock();
        if (remaining <= 0) break;
        const outcome = await wait(local ? remaining : Math.min(remaining, HIKU_POLL_RECHECK_MS));
        if (outcome === 'aborted' || abort.signal.aborted) return;
        if (outcome === 'event') {
          // Coalesce: let a burst of rows land, then answer them together.
          await sleep(HIKU_POLL_COALESCE_MS, abort.signal);
          if (abort.signal.aborted) return;
          break;
        }
        // Timed out. A turn on another machine is re-checked in the database, no more often than every 2 s.
        if (!local && deadline - rt.clock() > 0) {
          const recheck = await readBatch(c.id, after);
          if (recheck.messages.length > 0 || recheck.turn?.id !== watched) {
            batch = recheck;
            break;
          }
          local = recheck.turn.machineId === rt.machineId;
        }
      }
      if (abort.signal.aborted) return;
      const final = batch ?? (await readBatch(c.id, after));
      if (abort.signal.aborted) return;
      res.json(await answer(after, final, watched, { conversationId: c.id, userId }));
    } catch {
      serverError(res);
    } finally {
      unsubscribe?.();
      if (held) {
        rt.polls.held = Math.max(0, rt.polls.held - 1);
        const left = (rt.polls.byUser.get(userId) ?? 1) - 1;
        if (left > 0) rt.polls.byUser.set(userId, left);
        else rt.polls.byUser.delete(userId);
      }
    }
  });

  // ── progress and health ─────────────────────────────────────────────

  router.get('/conversations/:id/progress', async (req, res) => {
    try {
      const c = await ownConversation(req, res);
      if (!c) return;
      const [calls, computed] = await Promise.all([rt.store.listRecentToolCalls(c.id, 60), progressFor(rt, c)]);
      res.json({
        progress: computed.progress,
        // S6: short details from counts only ("7 saved"), and the linked agent for "Open in Agents".
        progress_detail: computed.detail,
        role_id: c.roleId,
        // "What Hiku has done": server labels only (R33), oldest first.
        actions: calls.map((t) => ({
          id: t.id,
          tool: t.tool,
          label: t.label,
          state: t.state,
          http_status: t.httpStatus,
          started_at: t.startedAt,
          finished_at: t.finishedAt,
        })),
      });
    } catch {
      serverError(res);
    }
  });

  router.get('/health', async (req, res) => {
    try {
      // S7 follow-up: whether the daily digest exists here at all (HIKU_DIGEST_ENABLED).
      res.json({ enabled: true, ...(await rt.status(req.authUser!.id)), digest_available: rt.config.digestEnabled === true, pictures_available: rt.config.picturesEnabled === true });
    } catch {
      serverError(res);
    }
  });

  return router;
}
