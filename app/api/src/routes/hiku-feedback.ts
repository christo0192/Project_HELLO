/**
 * Ask Hiku: the thumbs up / thumbs down on a Hiku reply (owner's item "4", 2026-12-23), under /api/hiku.
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the same
 * visibility gate (interviewer or admin, in the pilot list, never a shared viewer; anyone else gets the same
 * 404 as a missing path), with its own rate buckets in app.ts.
 *
 *   PUT    /conversations/:id/messages/:messageId/rating   { rating: 'up' | 'down', note? }  set my rating
 *   DELETE /conversations/:id/messages/:messageId/rating                                     clear my rating
 *   GET    /feedback/ratings?rating=&from=&to=&limit=&cursor=                                 admin: recent ratings
 *
 * The two rating routes reach a chat only when the signed-in user owns it and has not deleted it, and a message
 * only when it is a Hiku text reply of that chat: a stranger's chat, a hidden chat, a missing message, a user's
 * own message, a card or a notice all answer the same 404. The caller sends the state it wants (set this rating,
 * or clear it), never "toggle", so two quick presses cannot cross over; the answer says what is stored now.
 * One rating per user per reply (the table's unique key). The note rides with a "not helpful" rating only.
 *
 * The read route is for the people who improve Hiku: it lists the ratings of every user, newest first, with the
 * question that led to the reply and the reply's text, which is why the page tells the user, beside the buttons,
 * that the rating and the exchange are shared with HIKU admins. Plain API authorisation: the role is the
 * request's own, resolved by the sign-in check on every call, and every read of it is audited (the rows carry chat
 * text). Chats stay otherwise private to their owner: no other route reads another user's chat.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { recordAudit } from '../lib/audit.js';
import {
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  HIKU_RATING_NOTE_MAX,
  HIKU_RATINGS,
  type HikuFeedbackItem,
  type HikuRating,
} from '../lib/hiku/feedback-store.js';
import { hasBadText } from '../lib/hiku/pg-limits.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
export const HIKU_FEEDBACK_DEFAULT_DAYS = 30;
export const HIKU_FEEDBACK_MAX_DAYS = 92;
export const HIKU_FEEDBACK_PAGE_DEFAULT = 50;
export const HIKU_FEEDBACK_PAGE_MAX = 50;
/** The longest agent name stored (the table's CHECK counts characters). */
const AGENT_NAME_MAX = 40;

const ratingBodySchema = z
  .object({
    rating: z.enum(HIKU_RATINGS),
    // Up to 4 times the cap on the wire: the real limit is on characters after cleaning (below).
    note: z.string().max(HIKU_RATING_NOTE_MAX * 4).nullable().optional(),
  })
  .strict();

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string): void {
  res.status(status).json({ error: { code } });
}

function serverError(res: Response): void {
  if (!res.headersSent) fail(res, 500, 'hiku_error');
}

/** A note as stored: one line, no control characters or lone surrogates, trimmed; null when nothing is left. */
export function cleanRatingNote(raw: string): string | null {
  const text = raw.replace(CONTROL_RE, ' ').replace(LONE_SURROGATE_RE, '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/** The instant an India calendar day starts, as an ISO string. */
function istDayStart(day: string): string | null {
  if (!DAY_RE.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return new Date(ms - IST_OFFSET_MS).toISOString();
}

function istDayOf(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function itemView(i: HikuFeedbackItem): Record<string, unknown> {
  return {
    id: i.id,
    rating: i.rating,
    note: i.note,
    rated_at: i.ratedAt,
    user_id: i.userId,
    conversation_id: i.conversationId,
    message_id: i.messageId,
    message_seq: i.messageSeq,
    turn_id: i.turnId,
    model: i.modelReported,
    engine: i.engine,
    agent: i.agentId || i.agentName ? { id: i.agentId, name: i.agentName } : null,
    chat_hidden: i.chatHidden,
    // A deleted chat's words are never returned (the store does not read them); the rating itself is kept.
    // Each text is cut at 4,000 characters and says so.
    question: i.question ? { seq: i.question.seq, text: i.question.text, truncated: i.question.truncated } : null,
    reply: i.reply ? { text: i.reply.text, truncated: i.reply.truncated } : null,
  };
}

export function createHikuFeedbackRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();
  const startedAt = rt.clock();

  // The same visibility gate as the other Hiku routers: nothing below reads anything for anyone else.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  /**
   * The Hiku text reply `:messageId` of the chat `:id` when the signed-in user owns the chat and has not deleted
   * it; else a 404 has been sent. Whose chat first, so a stranger gets the same 404 whatever they send.
   */
  async function ownReply(req: Request, res: Response) {
    const id = String(req.params.id ?? '');
    const messageId = String(req.params.messageId ?? '');
    if (!UUID_RE.test(id) || !UUID_RE.test(messageId)) {
      notFound(res);
      return null;
    }
    const chat = await rt.chats.getConversation(id);
    if (!chat || chat.ownerId !== req.authUser?.id || chat.status !== 'active') {
      notFound(res);
      return null;
    }
    const message = await rt.feedback.messageForRating(chat.id, messageId.toLowerCase());
    if (!message || message.author !== 'hiku' || message.kind !== 'text') {
      notFound(res);
      return null;
    }
    return { chat, message };
  }

  router.put('/conversations/:id/messages/:messageId/rating', async (req, res) => {
    try {
      const found = await ownReply(req, res);
      if (!found) return;
      const user = req.authUser!;
      const parsed = ratingBodySchema.safeParse(req.body ?? {});
      if (!parsed.success || hasBadText(parsed.data.note ?? '')) return fail(res, 400, 'invalid_request');
      const { rating } = parsed.data;
      // No note sent: a "not helpful" pressed again leaves the note column out of the write, so the stored note is
      // kept atomically (no read first, and a clear that lands meanwhile is not undone); any other rating has none.
      let note: string | null | undefined;
      if (parsed.data.note === undefined) note = rating === 'down' ? undefined : null;
      else note = parsed.data.note === null ? null : cleanRatingNote(parsed.data.note);
      if (note && (rating !== 'down' || Array.from(note).length > HIKU_RATING_NOTE_MAX)) return fail(res, 400, 'invalid_request');

      // What produced the reply: the model its own turn reported. Each lookup fails open (the rating is the point),
      // and a value that is not known is left out of the write, so it never overwrites one stored earlier.
      let modelReported: string | null = null;
      if (found.message.turnId) {
        try {
          modelReported = (await rt.feedback.turnModel(found.message.turnId))?.slice(0, 100) ?? null;
        } catch {
          modelReported = null;
        }
      }
      let agentId: string | null = null;
      let agentName: string | null = null;
      if (rt.config.capabilities.user_agents === true) {
        try {
          const agent = await rt.mine.store.getChatAgent(user.id, found.chat.id);
          if (agent) {
            agentId = agent.id;
            agentName = Array.from(agent.name).slice(0, AGENT_NAME_MAX).join('');
          }
        } catch {
          agentId = null;
          agentName = null;
        }
      }

      const wrote = found.message.createdAt ? Date.parse(found.message.createdAt) : Number.NaN;
      const engineOfReply = Number.isFinite(wrote) && wrote >= startedAt ? rt.config.engine : null;
      const saved = await rt.feedback.setRating({
        userId: user.id,
        conversationId: found.chat.id,
        messageId: found.message.id,
        messageSeq: found.message.seq,
        turnId: found.message.turnId,
        rating,
        note,
        modelReported,
        // The turn does not record its engine. The process's engine is the reply's only when the reply was written
        // after this process started (the engine is read once at start); an older reply's engine is not known.
        engine: engineOfReply,
        agentId,
        agentName,
      });
      // The table's guard refused it (the chat or the reply is no longer this user's): not found.
      if (!saved) return notFound(res);
      res.json({ rating: { value: saved.rating, note: saved.note, updated_at: saved.updatedAt } });
    } catch {
      serverError(res);
    }
  });

  router.delete('/conversations/:id/messages/:messageId/rating', async (req, res) => {
    try {
      const found = await ownReply(req, res);
      if (!found) return;
      // Idempotent: clearing a rating that is not there is the same end state.
      await rt.feedback.clearRating(req.authUser!.id, found.message.id);
      res.json({ rating: null });
    } catch {
      serverError(res);
    }
  });

  // ── the admin read ──────────────────────────────────────────────────

  router.get('/feedback/ratings', async (req, res) => {
    try {
      // Plain API authorisation: admins only, answered as a missing path to everyone else.
      if (req.authUser?.appRole !== 'admin') return notFound(res);

      const q = req.query;
      const one = (key: string): string | undefined | null => {
        const v = q[key];
        if (v === undefined) return undefined;
        return typeof v === 'string' ? v : null;
      };
      const ratingQ = one('rating');
      const fromQ = one('from');
      const toQ = one('to');
      const limitQ = one('limit');
      const cursorQ = one('cursor');
      if (ratingQ === null || fromQ === null || toQ === null || limitQ === null || cursorQ === null) return fail(res, 400, 'invalid_request');
      let rating: HikuRating | undefined;
      if (ratingQ !== undefined) {
        if (ratingQ !== 'up' && ratingQ !== 'down') return fail(res, 400, 'invalid_request');
        rating = ratingQ;
      }
      let limit = HIKU_FEEDBACK_PAGE_DEFAULT;
      if (limitQ !== undefined) {
        if (!/^\d{1,3}$/.test(limitQ) || Number(limitQ) < 1 || Number(limitQ) > HIKU_FEEDBACK_PAGE_MAX) return fail(res, 400, 'invalid_request');
        limit = Number(limitQ);
      }
      const after = cursorQ === undefined ? undefined : decodeFeedbackCursor(cursorQ);
      if (after === null) return fail(res, 400, 'invalid_request');

      // The window is whole India days: `from` and `to` are both inclusive; the default is the last 30 days.
      const toDay = toQ ?? istDayOf(rt.clock());
      const toStart = istDayStart(toDay);
      if (!toStart) return fail(res, 400, 'invalid_request');
      const fromDay = fromQ ?? istDayOf(Date.parse(toStart) - (HIKU_FEEDBACK_DEFAULT_DAYS - 1) * DAY_MS);
      const fromIso = istDayStart(fromDay);
      if (!fromIso) return fail(res, 400, 'invalid_request');
      const toIso = new Date(Date.parse(toStart) + DAY_MS).toISOString();
      const span = (Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS;
      if (span < 1 || span > HIKU_FEEDBACK_MAX_DAYS) return fail(res, 400, 'invalid_request');

      const window = { fromIso, toIso };
      const [page, totals] = await Promise.all([
        rt.feedback.listRatings({ ...window, ...(rating ? { rating } : {}) }, { limit, ...(after ? { after } : {}) }),
        // The day totals ride with the first page only, and ignore the rating filter (up and down side by side).
        after ? Promise.resolve(null) : rt.feedback.dailyTotals(window),
      ]);
      // The rows carry other people's chat text: the read is recorded BEFORE anything is sent, and fails closed: when
      // the audit row cannot be written no text leaves (a plain 500). The row names the ratings returned (at most
      // one page of ids, never any chat text).
      await recordAudit(req, 'resource.list', 200, {
        failClosed: true,
        // Ids, a count and the validated filter only (the redactor would mangle digit-heavy ids).
        skipRedact: true,
        metadata: {
          resource: 'hiku_reply_rating',
          count: page.items.length,
          rating_ids: page.items.map((i) => i.id),
          rating: rating ?? 'all',
          from: fromDay,
          to: toDay,
        },
      });
      const last = page.items[page.items.length - 1];
      res.json({
        window: { from: fromDay, to: toDay, timezone: 'Asia/Kolkata' },
        totals: totals ? { up: totals.up, down: totals.down, truncated: totals.truncated } : null,
        daily: totals ? totals.days : null,
        ratings: page.items.map(itemView),
        next_cursor: page.hasMore && last ? encodeFeedbackCursor(last.cursor) : null,
      });
    } catch {
      serverError(res);
    }
  });

  return router;
}
