/**
 * routes/whatsapp-staff-reply.ts: TAs reply to a candidate's WhatsApp chat from HIKU (M054, migration
 * 0231), mounted at /api/whatsapp next to routes/whatsapp-staff.ts behind staff sign-in. The JSON is in
 * routes/whatsapp-staff-reply-types.ts.
 *
 * Roles: only the standalone WhatsApp page calls these routes (the candidate page's panel is read only),
 * and that page is hidden from interviewers (M056, owner 2026-12-22): 403. A viewer and an admin read the
 * reply state and the switch; an admin replies, hands back and turns the switch. A shared view-only visitor never reaches these
 * routes (lib/shared-viewer-routes.ts lists none of them: the uniform 403).
 *
 * Every rule is checked in SQL under the thread's lock (whatsapp_staff_reply). The API first reads the
 * switch (403 off), then whether a WhatsApp sender exists (409 not_connected), then the text
 * (staffReplyProblem: 422), all before the write is called. Errors never echo input. Logs carry codes only: never the text, a name, a number
 * or an id.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { loadWhatsappConfig, whatsappCanSend, type WhatsappConfig } from '../integrations/whatsapp/config.js';
import { lexyBookingState, type LexyBooking } from '../integrations/whatsapp/lexy-sender.js';
import { staffReplyProblem } from '../integrations/whatsapp/staff-reply.js';
import { createSupabaseStaffReplyStore, type StaffReplyStore } from '../integrations/whatsapp/staff-reply-store.js';
import type { Json } from '../integrations/whatsapp/store.js';
import { createLogger } from '../lib/logger.js';
import { ownerFilterOf, requireRole, requireWhatsappPageReader } from '../lib/rbac.js';
import { supabase } from '../lib/supabase.js';
import type {
  WhatsappStaffHandbackResult,
  WhatsappStaffReplyBlock,
  WhatsappStaffReplyError,
  WhatsappStaffReplyRefusal,
  WhatsappStaffReplySendResult,
  WhatsappStaffReplySettings,
  WhatsappStaffReplyState,
  WhatsappStaffReplySwitchResult,
} from './whatsapp-staff-reply-types.js';

type Role = 'admin' | 'interviewer' | 'viewer';
type Actor = { id: string; role: Role };

export type StaffReplyLog = (event: 'whatsapp_staff_reply', fields: { code?: string; outcome?: string }) => void;

export interface WhatsappStaffReplyRouterDeps {
  store?: () => StaffReplyStore;
  config?: () => WhatsappConfig;
  booking?: () => LexyBooking;
  clock?: () => Date;
  log?: StaffReplyLog;
}

const UUID = z.string().uuid();
// A Postgres timestamptz as JSON gives it ("2026-11-03T04:35:00.123456+00:00") or an ISO instant.
const INSTANT = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/);

const replyBody = z.object({
  // A shape guard only (F13: UTF-16 units); every length rule is staffReplyProblem's, in code points.
  text: z.string().max(4000),
  client_key: UUID,
  seen_until: INSTANT,
}).strict();
const emptyBody = z.object({}).strict();
const switchBody = z.object({
  on: z.boolean(),
  expected_version: z.number().int().min(0).max(2_147_483_647),
}).strict();

const BLOCKS: readonly string[] = ['off', 'paused', 'dsar_hold', 'opted_out', 'number_changed', 'window_closed', 'bot_replying'];
const CONFLICT: readonly string[] = ['paused', 'dsar_hold', 'opted_out', 'number_changed', 'window_closed', 'bot_replying', 'stale_view'];
const TEXT: readonly string[] = ['empty', 'too_long', 'bad_characters', 'link_not_allowed', 'contact_in_text'];
const RATE: readonly string[] = ['rate_limited_thread', 'rate_limited_you'];

function fail(res: Response, http: number, error: WhatsappStaffReplyError['error'], extra: Omit<WhatsappStaffReplyError, 'error'> = {}): Response {
  return res.status(http).json({ error, ...extra } satisfies WhatsappStaffReplyError);
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function body<T>(schema: z.ZodType<T>, req: Request): T | null {
  const r = schema.safeParse(req.body ?? {});
  return r.success ? r.data : null;
}

function actorOf(req: Request): Actor | null {
  const u = req.authUser;
  if (!u || typeof u.id !== 'string') return null;
  return { id: u.id, role: u.appRole };
}

/** The conversation read's owner rule (whatsapp-staff.ts). Null: every candidate. */
const ownerScope = (a: Actor): string | null => ownerFilterOf({ id: a.id, appRole: a.role });

function defaultLog(): StaffReplyLog {
  const logger = createLogger('whatsapp_staff_reply');
  return (event, fields) => {
    const code = fields.code ?? fields.outcome;
    logger.info('unknown_event', { error_category: event, ...(code !== undefined ? { error_type: code.slice(0, 48) } : {}) });
  };
}

export function createWhatsappStaffReplyRouter(deps: WhatsappStaffReplyRouterDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? (() => createSupabaseStaffReplyStore(supabase as unknown as SupabaseClient));
  const config = deps.config ?? (() => loadWhatsappConfig(process.env));
  const booking = deps.booking ?? lexyBookingState;
  const clock = deps.clock ?? (() => new Date());
  const log = deps.log ?? defaultLog();
  const nowIso = () => clock().toISOString();

  // Every handler is wrapped: an unexpected throw is a closed 503, never a stack or an input echo.
  const safe = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, _next: NextFunction): void => {
      fn(req, res).catch(() => {
        if (!res.headersSent) fail(res, 503, req.method === 'GET' ? 'whatsapp_read_error' : 'whatsapp_write_error');
      });
    };

  router.get('/conversations/:threadId/reply-state', requireWhatsappPageReader, safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.threadId);
    if (!id.success) return fail(res, 400, 'invalid_request');
    const j = await store().check(id.data, ownerScope(actor), nowIso());
    if (j.status === 'not_found' || j.status === 'not_deployed') return fail(res, 404, 'not_found');
    if (j.status !== 'ok') return fail(res, 503, 'whatsapp_read_error');
    const maySend = actor.role !== 'viewer';
    const connected = whatsappCanSend(config());
    const sqlCode = typeof j.code === 'string' && BLOCKS.includes(j.code) ? (j.code as WhatsappStaffReplyBlock) : null;
    // `off` first (the switch is the first thing a TA is told), then the connection, then the SQL's rules.
    const code: WhatsappStaffReplyBlock | null = sqlCode === 'off' ? 'off' : !connected ? 'not_connected' : sqlCode;
    const quiet = str(j.quiet_until);
    const out: WhatsappStaffReplyState = {
      can_reply: maySend && connected && j.can_reply === true && sqlCode === null,
      code,
      may_send: maySend,
      switch_on: j.on === true,
      bot: j.bot === 'lexy' ? 'lexy' : 'christy',
      last_inbound_at: str(j.last_inbound_at),
      window_open_until: str(j.window_open_until),
      quiet_until: quiet,
      bot_quiet: quiet !== null,
    };
    return res.json(out);
  }));

  router.post('/conversations/:threadId/reply', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.threadId);
    const b = body(replyBody, req);
    if (!id.success || b === null) return fail(res, 400, 'invalid_request');
    // The switch is the first thing a TA is told, then the connection, then the text; SQL checks again.
    const sw = await store().settings();
    if (sw.status === 'db_error' || sw.status === 'bad_answer') {
      log('whatsapp_staff_reply', { code: 'write_error' });
      return fail(res, 503, 'whatsapp_write_error');
    }
    if (sw.status !== 'ok' || sw.on !== true) {
      log('whatsapp_staff_reply', { code: 'off' });
      return fail(res, 403, 'refused', { code: 'off' });
    }
    if (!whatsappCanSend(config())) {
      log('whatsapp_staff_reply', { code: 'not_connected' });
      return fail(res, 409, 'refused', { code: 'not_connected' });
    }
    const book = booking();
    const bookUrl = book.publicOn ? book.bookUrl : null;
    const problem = staffReplyProblem(b.text, bookUrl);
    if (problem !== null) {
      log('whatsapp_staff_reply', { code: problem });
      return fail(res, 422, 'refused', { code: problem });
    }
    const j = await store().send({
      threadId: id.data,
      actorId: actor.id,
      ownerId: ownerScope(actor),
      text: b.text,
      allowedUrl: bookUrl,
      clientKey: b.client_key,
      seenUntil: b.seen_until,
      now: nowIso(),
    });
    return sendAnswer(res, j);
  }));

  function sendAnswer(res: Response, j: Json): Response {
    const status = String(j.status);
    if (status === 'ok') {
      const duplicate = j.duplicate === true;
      log('whatsapp_staff_reply', { outcome: duplicate ? 'duplicate' : 'queued' });
      return res.json({
        status: 'ok', message_id: str(j.message_id), duplicate, quiet_until: str(j.quiet_until),
      } satisfies WhatsappStaffReplySendResult);
    }
    const known = status === 'off' || CONFLICT.includes(status) || TEXT.includes(status) || RATE.includes(status)
      || status === 'not_found' || status === 'invalid_request';
    log('whatsapp_staff_reply', { code: known ? status : 'write_error' });
    if (status === 'invalid_request') return fail(res, 400, 'invalid_request');
    if (status === 'not_found') return fail(res, 404, 'not_found');
    if (status === 'off') return fail(res, 403, 'refused', { code: 'off' });
    const code = status as WhatsappStaffReplyRefusal;
    if (CONFLICT.includes(status)) return fail(res, 409, 'refused', { code });
    if (TEXT.includes(status)) return fail(res, 422, 'refused', { code });
    if (RATE.includes(status)) return fail(res, 429, 'refused', { code });
    return fail(res, 503, 'whatsapp_write_error');
  }

  router.post('/conversations/:threadId/handback', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.threadId);
    if (!id.success || body(emptyBody, req) === null) return fail(res, 400, 'invalid_request');
    const j = await store().handback(id.data, actor.id, ownerScope(actor), nowIso());
    if (j.status === 'ok') {
      return res.json({ status: 'ok', changed: j.changed === true } satisfies WhatsappStaffHandbackResult);
    }
    if (j.status === 'not_found') return fail(res, 404, 'not_found');
    if (j.status === 'invalid_request') return fail(res, 400, 'invalid_request');
    return fail(res, 503, 'whatsapp_write_error');
  }));

  router.get('/staff-reply/settings', requireWhatsappPageReader, safe(async (_req, res) => {
    const j = await store().settings();
    const canSend = whatsappCanSend(config());
    // F9: before 0231 is applied the switch reads off.
    if (j.status === 'not_deployed') return res.json({ on: false, version: 0, can_send: canSend } satisfies WhatsappStaffReplySettings);
    if (j.status !== 'ok') return fail(res, 503, 'whatsapp_read_error');
    return res.json({
      on: j.on === true,
      version: typeof j.version === 'number' ? j.version : 0,
      can_send: canSend,
    } satisfies WhatsappStaffReplySettings);
  }));

  router.post('/staff-reply/switch', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(switchBody, req);
    if (b === null) return fail(res, 400, 'invalid_request');
    const j = await store().setSwitch(b.on, b.expected_version, actor.id, nowIso());
    if (j.status === 'ok' && typeof j.version === 'number') {
      return res.json({ status: 'ok', version: j.version } satisfies WhatsappStaffReplySwitchResult);
    }
    if (j.status === 'version_conflict') {
      return fail(res, 409, 'version_conflict', typeof j.version === 'number' ? { version: j.version } : {});
    }
    if (j.status === 'invalid_request') return fail(res, 400, 'invalid_request');
    return fail(res, 503, 'whatsapp_write_error');
  }));

  return router;
}

export const whatsappStaffReplyRouter = createWhatsappStaffReplyRouter();
