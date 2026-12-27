/**
 * routes/whatsapp-staff.ts: the HIKU WhatsApp page's API (M052, design 6.1), mounted at /api/whatsapp
 * behind staff sign-in. The JSON is in routes/whatsapp-staff-types.ts.
 *
 * Roles:
 *   viewer, admin   the page's reads (overview, conversations, questions, approved answers). The page is
 *                   hidden from interviewers (M056, owner 2026-12-22): 403.
 *   interviewer up  Lexy invites, any candidate: the candidate page sends them too.
 *   admin           the invitable list (this page only), switches, approved answers, dismissing a
 *                   question, "mark done", "invite again", Lexy test numbers.
 * A shared view-only visitor never reaches these routes (lib/shared-viewer-routes.ts lists none of
 * them: the uniform 403); signed out is the middleware's 401.
 *
 * Every write is compare-and-set where the data has a version, and is audited in SQL with codes only
 * (whatsapp_control_events or whatsapp_staff_events). Errors never echo input: a bad body or query is
 * `400 invalid_request` with no detail. Nothing here logs a number, a name, a word or a Meta id.
 *
 * F9: a 0222 read that is not deployed yet answers an empty result (the overview: every switch off,
 * zero counts); a write answers 503.
 */
import { createHash } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { loadWhatsappConfig, whatsappCanSend, whatsappWebhookActive, type WhatsappConfig } from '../integrations/whatsapp/config.js';
import { lexyBookingState, type LexyBooking } from '../integrations/whatsapp/lexy-sender.js';
import { messageIdsOf, panelMessages, type PanelLane } from '../integrations/whatsapp/render.js';
import { createSupabaseWhatsappStaffStore, type Json, type WhatsappStaffStore } from '../integrations/whatsapp/store.js';
import { hasFullAccess, ownerFilterOf, requireRole, requireWhatsappPageReader } from '../lib/rbac.js';
import { supabase } from '../lib/supabase.js';
import type {
  LexyEligibleList,
  LexyInviteItemResult,
  LexyInviteResponse,
  LexyInviteState,
  LexyTestNumbersResponse,
  WhatsappAnswer,
  WhatsappAnswerList,
  WhatsappAnswerWriteResponse,
  WhatsappConversation,
  WhatsappConversationList,
  WhatsappConversationListItem,
  WhatsappOpenQuestion,
  WhatsappOverview,
  WhatsappOverviewBook,
  WhatsappOverviewNatural,
  WhatsappOverviewTap,
  WhatsappQuestionList,
  WhatsappStaffError,
  WhatsappSwitchResponse,
} from './whatsapp-staff-types.js';

export const WHATSAPP_ANSWERS_MAX_ACTIVE = 200;
export const LEXY_INVITE_MAX_ITEMS = 50;

type Role = 'admin' | 'interviewer' | 'viewer';
type Actor = { id: string; role: Role };

export interface WhatsappStaffRouterDeps {
  store?: () => WhatsappStaffStore;
  config?: () => WhatsappConfig;
  booking?: () => LexyBooking;
  clock?: () => Date;
  /**
   * Of these application links, the ones whose candidate the caller may act on (admin and interviewer:
   * all that exist). Null when it cannot be read.
   */
  visibleLinks?: (linkIds: readonly string[], actor: Actor) => Promise<Set<string> | null>;
}

const UUID = z.string().uuid();
const CODE = /^[a-z0-9_]{1,48}$/;
const CURSOR = z.string().regex(/^[A-Za-z0-9_\-:.=+/]{1,200}$/);

function fail(res: Response, http: number, error: WhatsappStaffError['error'], extra: Omit<WhatsappStaffError, 'error'> = {}): Response {
  return res.status(http).json({ error, ...extra } satisfies WhatsappStaffError);
}

const asCode = (v: unknown): string | null => (typeof v === 'string' && CODE.test(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const bool = (v: unknown): boolean => v === true;
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A write's SQL status as an HTTP answer; null when it is ok. */
function writeFailure(res: Response, j: Json): Response | null {
  const status = String(j.status);
  if (status === 'ok') return null;
  if (status === 'version_conflict') return fail(res, 409, 'version_conflict', typeof j.version === 'number' ? { version: j.version } : {});
  if (status === 'not_found') return fail(res, 404, 'not_found');
  if (status === 'invalid_request') return fail(res, 400, 'invalid_request');
  if (status === 'db_error' || status === 'not_deployed' || status === 'bad_answer' || status === 'control_missing') {
    return fail(res, 503, 'whatsapp_write_error');
  }
  return fail(res, 422, 'refused', { code: asCode(status) ?? 'refused' });
}

/**
 * No URL, email address or phone number in staff-written answer text. The first pattern is 0222's
 * whatsapp_text_has_contact word for word (ten digits with at most one space or dash between them, so a
 * range like "10000 - 20000" passes); the API also refuses a bare web address such as example.com.
 */
export function hasContactOrLink(text: string): boolean {
  return /(https?:\/\/|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|([0-9][ -]?){9}[0-9])/i.test(text)
    || /\b[a-z0-9-]+\.(com|in|org|net|io|co|ai|ly|me|app|link)\b/i.test(text);
}

const TEXT_OK = (max: number) => z.string().trim().min(1).max(max).refine((t) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t));

const switchBody = z.object({
  // M063: `book` (Christy books a call time on WhatsApp). M066: `natural` (natural chat, both bots) and its parts:
  // `natural_times` (everyday times), `natural_hinglish` (Hinglish replies); a part works only while `natural` is on.
  switch: z.enum(['warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto', 'tap', 'book', 'natural', 'natural_times', 'natural_hinglish']),
  on: z.boolean(),
  // M053: only for `tap` (Christy's no-tap wait, 10 to 480 minutes; absent keeps the stored wait).
  wait_minutes: z.number().int().min(10).max(480).optional(),
  expected_version: z.number().int().min(0).max(2_147_483_647),
}).strict().refine((b) => b.wait_minutes === undefined || b.switch === 'tap');

const answerBody = z.object({
  bot: z.enum(['lexy', 'christy', 'both']),
  job_mapping_id: UUID.nullable(),
  question: TEXT_OK(300),
  answer: TEXT_OK(600),
  question_id: UUID.nullable().optional(),
}).strict();

const answerEditBody = answerBody.omit({ question_id: true }).extend({ expected_version: z.number().int().min(0).max(2_147_483_647) }).strict();

const inviteBody = z.object({
  application_link_ids: z.array(UUID).min(1).max(LEXY_INVITE_MAX_ITEMS),
  source: z.enum(['manual', 'bulk']).optional(),
}).strict();

const testNumberBody = z.object({
  phone: z.string().regex(/^\+91[6-9][0-9]{9}$/),
  expected_version: z.number().int().min(0).max(2_147_483_647),
}).strict();

const versionBody = z.object({ expected_version: z.number().int().min(0).max(2_147_483_647) }).strict();
const emptyBody = z.object({}).strict();

const listQuery = z.object({
  bot: z.enum(['christy', 'lexy']).optional(),
  state: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  needs_team: z.enum(['true', 'false']).optional(),
  q: z.string().trim().min(2).max(80).refine((t) => !/[\u0000-\u001f\u007f%_\\]/.test(t)).optional(),
  cursor: CURSOR.optional(),
  limit: z.string().regex(/^\d{1,3}$/).optional(),
}).strict();

function body<T>(schema: z.ZodType<T>, req: Request): T | null {
  const r = schema.safeParse(req.body ?? {});
  return r.success ? r.data : null;
}

function actorOf(req: Request): Actor | null {
  const u = req.authUser;
  if (!u || typeof u.id !== 'string') return null;
  return { id: u.id, role: u.appRole };
}

/** Null: every candidate. The one rule of lib/rbac.ts. */
const ownerScope = (a: Actor): string | null => ownerFilterOf({ id: a.id, appRole: a.role });

/** Admin and interviewer: every existing link (M056). Anyone else: none. */
async function defaultVisibleLinks(linkIds: readonly string[], actor: Actor): Promise<Set<string> | null> {
  if (!hasFullAccess(actor.role)) return new Set();
  try {
    const { data, error } = await supabase.from('ashby_application_links').select('id').in('id', [...linkIds]);
    if (error || !Array.isArray(data)) return null;
    return new Set((data as { id: string }[]).map((r) => r.id));
  } catch {
    return null;
  }
}

function firstWord(name: string | null): string | null {
  if (name === null) return null;
  return name.trim().split(/\s+/)[0] ?? null;
}

const threadBot = (lane: unknown): 'christy' | 'lexy' => (lane === 'lexy' ? 'lexy' : 'christy');
const asLane = (lane: unknown): PanelLane => (lane === 'lexy' || lane === 'cold' ? lane : 'warm');

export function createWhatsappStaffRouter(deps: WhatsappStaffRouterDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? (() => createSupabaseWhatsappStaffStore(supabase as unknown as SupabaseClient));
  const config = deps.config ?? (() => loadWhatsappConfig(process.env));
  const booking = deps.booking ?? lexyBookingState;
  const clock = deps.clock ?? (() => new Date());
  const visibleLinks = deps.visibleLinks ?? defaultVisibleLinks;
  const nowIso = () => clock().toISOString();

  // Every handler is wrapped: an unexpected throw is a closed 503, never a stack or an input echo.
  const safe = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, _next: NextFunction): void => {
      fn(req, res).catch(() => {
        if (!res.headersSent) fail(res, 503, req.method === 'GET' ? 'whatsapp_read_error' : 'whatsapp_write_error');
      });
    };

  // ── Overview ────────────────────────────────────────────────────────────────────────────────────
  router.get('/overview', requireWhatsappPageReader, safe(async (req, res) => {
    const actor = actorOf(req)!;
    const c = config();
    const b = booking();
    let j = await store().overview(nowIso());
    if (j.status === 'db_error' || j.status === 'bad_answer') return fail(res, 503, 'whatsapp_read_error');
    if (j.status === 'not_deployed') j = {};
    const sw = obj(j.switches);
    const sender = obj(j.sender);
    // M053: the "Call me now" switch and today's counts; null when 0230 is not there (F9) or the read failed.
    let tap: WhatsappOverviewTap | null = null;
    const s = store();
    if (typeof s.tapOverview === 'function') {
      const t = await s.tapOverview(nowIso());
      if (t.status === 'ok') {
        const td = obj(t.today);
        tap = {
          on: bool(t.tap_on),
          wait_minutes: num(t.tap_wait_minutes) || 120,
          version: num(t.version),
          // The template's name is set (M054 SF-3): arming is the switch route's not_armed, not this hint's.
          template_ready: c.templateWarmTap !== null,
          today: { taps: num(td.taps), dialled_2min: num(td.dialled_2min), missed: num(td.missed), lapsed: num(td.lapsed) },
        };
      }
    }
    // M063: the "book a call time" switch; null when 0246 is not there (F9), the method is missing or the read failed.
    let book: WhatsappOverviewBook | null = null;
    if (typeof s.bookSwitchState === 'function') {
      const bk = await s.bookSwitchState();
      if (bk.status === 'ok') book = { on: bool(bk.book_on), version: num(bk.version), armed: c.bookEnabled };
    }
    // M066: the "Natural chat" switch; null when 0260 is not there, the method is missing or the read failed.
    let natural: WhatsappOverviewNatural | null = null;
    if (typeof s.naturalSwitchState === 'function') {
      const nt = await s.naturalSwitchState();
      if (nt.status === 'ok') {
        natural = {
          on: bool(nt.natural_on), version: num(nt.version), armed: c.naturalEnabled,
          ...(typeof nt.times_on === 'boolean' ? { times: nt.times_on } : {}),
          ...(typeof nt.natural_hinglish_on === 'boolean' ? { hinglish: nt.natural_hinglish_on } : {}),
        };
      }
    }
    const today = obj(j.today);
    const christy = obj(today.christy);
    const lexy = obj(today.lexy);
    const out: WhatsappOverview = {
      switches: {
        christy: {
          warm: bool(sw.warm),
          cold: bool(sw.cold),
          tests: bool(sw.tests),
          paused: bool(sw.paused),
          pause_reason: asCode(sw.pause_reason),
          cold_rule_in_force: bool(sw.cold_rule_in_force),
        },
        lexy: {
          manual: bool(sw.lexy_manual),
          auto: bool(sw.lexy_auto),
          auto_held: bool(sw.lexy_auto_held),
          auto_held_reason: asCode(sw.lexy_auto_held_reason),
          auto_held_at: str(sw.lexy_auto_held_at),
          test_numbers_count: num(sw.test_numbers_count),
        },
        version: num(j.version),
      },
      sender: { healthy: bool(sender.healthy), last_beat_at: str(sender.last_beat_at) },
      config: {
        can_send: whatsappCanSend(c),
        webhook: whatsappWebhookActive(c),
        chat_enabled: c.chatEnabled,
        public_booking_on: b.publicOn,
        lexy_reminder_on: c.templateLexyReminder !== null,
      },
      today: {
        total_cap: c.dailyCap,
        used: num(today.used),
        christy: { warm: num(christy.warm), cold: num(christy.cold) },
        lexy: { invites: num(lexy.invites), reminders: num(lexy.reminders) },
        lexy_cap: c.lexyDailyCap,
        reserve: c.christyReserve,
      },
      needs_team: num(j.needs_team),
      open_questions: num(j.open_questions),
      jobs_without_r1: arr(j.jobs_without_r1).flatMap((x) => {
        const r = obj(x);
        return typeof r.job_mapping_id === 'string' ? [{ job_mapping_id: r.job_mapping_id, job_title: str(r.title) ?? str(r.job_title) }] : [];
      }),
      caller: {
        role: actor.role,
        can_switch: actor.role === 'admin',
        can_invite: actor.role !== 'viewer',
        can_edit_answers: actor.role === 'admin',
      },
      tap,
      book,
      natural,
    };
    return res.json(out);
  }));

  // ── Switches (admin) ────────────────────────────────────────────────────────────────────────────
  router.post('/switches', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(switchBody, req);
    if (b === null) return fail(res, 400, 'invalid_request');
    const s = store();
    if (b.switch === 'tap') {
      // FX-8: the env flag is the deploy arm; the database switch cannot be turned on while it is off.
      if (b.on && !config().tapEnabled) return fail(res, 409, 'refused', { code: 'not_armed' });
      if (typeof s.setTapSwitch !== 'function') return fail(res, 503, 'whatsapp_write_error');
      const t = await s.setTapSwitch(b.on, b.wait_minutes ?? null, b.expected_version, actor.id, nowIso());
      const tapFailed = writeFailure(res, t);
      if (tapFailed) return tapFailed;
      return res.json({ status: 'ok', version: num(t.version) } satisfies WhatsappSwitchResponse);
    }
    if (b.switch === 'book') {
      // M063: as tap: the env arm WHATSAPP_BOOK_ENABLED must be on before the database switch can be.
      if (b.on && !config().bookEnabled) return fail(res, 409, 'refused', { code: 'not_armed' });
      if (typeof s.setBookSwitch !== 'function') return fail(res, 503, 'whatsapp_write_error');
      const k = await s.setBookSwitch(b.on, b.expected_version, actor.id, nowIso());
      const bookFailed = writeFailure(res, k);
      if (bookFailed) return bookFailed;
      return res.json({ status: 'ok', version: num(k.version) } satisfies WhatsappSwitchResponse);
    }
    if (b.switch === 'natural' || b.switch === 'natural_hinglish') {
      // M066: as tap and book: the env arm WHATSAPP_NATURAL_ENABLED must be on before the database switch can be.
      if (b.on && !config().naturalEnabled) return fail(res, 409, 'refused', { code: 'not_armed' });
      const set = b.switch === 'natural' ? s.setNaturalSwitch : s.setNaturalHinglishSwitch;
      if (typeof set !== 'function') return fail(res, 503, 'whatsapp_write_error');
      const k = await set.call(s, b.on, b.expected_version, actor.id, nowIso());
      const naturalFailed = writeFailure(res, k);
      if (naturalFailed) return naturalFailed;
      return res.json({ status: 'ok', version: num(k.version) } satisfies WhatsappSwitchResponse);
    }
    if (b.switch === 'natural_times') {
      if (b.on && !config().naturalEnabled) return fail(res, 409, 'refused', { code: 'not_armed' });
      if (typeof s.setNaturalPart !== 'function') return fail(res, 503, 'whatsapp_write_error');
      const k = await s.setNaturalPart('times', b.on, b.expected_version, actor.id, nowIso());
      const partFailed = writeFailure(res, k);
      if (partFailed) return partFailed;
      return res.json({ status: 'ok', version: num(k.version) } satisfies WhatsappSwitchResponse);
    }
    const j = b.switch === 'lexy_manual' || b.switch === 'lexy_auto'
      ? await s.setLexySwitch(b.switch, b.on, b.expected_version, actor.id, nowIso())
      : await s.setChristySwitch(b.switch, b.on, b.expected_version, actor.id, nowIso());
    const failed = writeFailure(res, j);
    if (failed) return failed;
    return res.json({ status: 'ok', version: num(j.version) } satisfies WhatsappSwitchResponse);
  }));

  // ── Conversations ───────────────────────────────────────────────────────────────────────────────
  router.get('/conversations', requireWhatsappPageReader, safe(async (req, res) => {
    const actor = actorOf(req)!;
    const q = listQuery.safeParse(req.query ?? {});
    if (!q.success) return fail(res, 400, 'invalid_request');
    const filters: Json = {};
    if (q.data.bot) filters.bot = q.data.bot;
    if (q.data.state) filters.state = q.data.state;
    if (q.data.needs_team) filters.needs_team = q.data.needs_team === 'true';
    if (q.data.q) filters.q = q.data.q;
    const limit = Math.min(100, Math.max(1, Number(q.data.limit ?? 50) || 50));
    const j = await store().conversationList(ownerScope(actor), filters, q.data.cursor ?? null, limit);
    if (j.status === 'not_deployed') return res.json({ items: [], next_cursor: null } satisfies WhatsappConversationList);
    if (j.status !== 'ok') return fail(res, j.status === 'invalid_request' ? 400 : 503, j.status === 'invalid_request' ? 'invalid_request' : 'whatsapp_read_error');
    const items: WhatsappConversationListItem[] = arr(j.items).flatMap((x) => {
      const r = obj(x);
      if (typeof r.thread_id !== 'string') return [];
      const lane = asLane(r.lane ?? (r.bot === 'lexy' ? 'lexy' : 'warm'));
      const lastFrom = r.last_from === 'candidate' ? 'candidate' : r.last_from === null || r.last_from === undefined ? null : 'us';
      return [{
        thread_id: r.thread_id,
        candidate_id: str(r.candidate_id),
        name: str(r.name),
        job_title: str(r.job_title),
        bot: r.bot === 'lexy' || r.bot === 'christy' ? r.bot : threadBot(lane),
        lane,
        state: asCode(r.state) ?? 'unknown',
        needs_team: bool(r.needs_team),
        last_activity_at: str(r.last_activity_at),
        last_from: lastFrom,
      }];
    });
    return res.json({ items, next_cursor: str(j.next_cursor) } satisfies WhatsappConversationList);
  }));

  router.get('/conversations/:threadId', requireWhatsappPageReader, safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.threadId);
    if (!id.success) return fail(res, 400, 'invalid_request');
    const j = await store().conversationView(id.data, ownerScope(actor));
    if (j.status === 'not_found' || j.status === 'not_deployed') return fail(res, 404, 'not_found');
    if (j.status !== 'ok') return fail(res, 503, 'whatsapp_read_error');
    const t = obj(j.thread);
    if (typeof t.id !== 'string') return fail(res, 503, 'whatsapp_read_error');
    const lane = asLane(t.lane);
    const name = str(t.name);
    const jobTitle = str(t.job_title);
    const inv = j.invite === null || j.invite === undefined ? null : obj(j.invite);
    const c = config();
    // M066: which words each reply was sent with, read only while the env arm is on.
    const s = store();
    const voices = c.naturalEnabled && typeof s.naturalVoices === 'function' ? await s.naturalVoices(messageIdsOf(j.messages)) : undefined;
    const out: WhatsappConversation = {
      thread: {
        id: t.id,
        bot: t.bot === 'lexy' || t.bot === 'christy' ? t.bot : threadBot(lane),
        lane,
        candidate_id: str(t.candidate_id),
        name,
        job_title: jobTitle,
        state: asCode(t.state) ?? 'unknown',
        needs_team: bool(t.needs_team),
        opted_out: bool(t.opted_out),
      },
      invite: inv === null || typeof inv.id !== 'string' ? null : {
        id: inv.id,
        state: (asCode(inv.state) ?? 'requested') as LexyInviteState,
        source: inv.source === 'bulk' || inv.source === 'auto_r1' ? inv.source : 'manual',
        refused_code: asCode(inv.refused_code),
        requested_at: str(inv.requested_at),
        invite_sent_at: str(inv.invite_sent_at),
        reminder_sent_at: str(inv.reminder_sent_at),
        link_sent_at: str(inv.link_sent_at),
        booked_at: str(inv.booked_at),
        closed_reason: asCode(inv.closed_reason),
        closed_at: str(inv.closed_at),
        // Minor 7: the SQL view knows whether it was already sent again (again_at); an older view without the
        // flag: expired and not re-sent. The dead "refused daily_cap" branch is gone.
        can_invite_again: actor.role === 'admin' && (typeof inv.can_invite_again === 'boolean'
          ? inv.can_invite_again
          : inv.state === 'expired' && (inv.again_at === null || inv.again_at === undefined)),
      },
      messages: panelMessages(j.messages, lane, firstWord(name), jobTitle ?? '', c.handoffContact, { bookUrl: booking().bookUrl, ...(voices === undefined ? {} : { voices }) }),
      window_open_until: str(j.window_open_until),
    };
    return res.json(out);
  }));

  router.post('/conversations/:threadId/done', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.threadId);
    if (!id.success || body(emptyBody, req) === null) return fail(res, 400, 'invalid_request');
    const j = await store().conversationDone(id.data, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok' });
  }));

  // ── Questions to answer ─────────────────────────────────────────────────────────────────────────
  router.get('/questions', requireWhatsappPageReader, safe(async (req, res) => {
    const actor = actorOf(req)!;
    const q = z.object({ cursor: CURSOR.optional() }).strict().safeParse(req.query ?? {});
    if (!q.success) return fail(res, 400, 'invalid_request');
    const j = await store().questionList(ownerScope(actor), q.data.cursor ?? null, 50);
    if (j.status === 'not_deployed') return res.json({ items: [], next_cursor: null } satisfies WhatsappQuestionList);
    if (j.status !== 'ok') return fail(res, 503, 'whatsapp_read_error');
    const items: WhatsappOpenQuestion[] = arr(j.items).flatMap((x) => {
      const r = obj(x);
      if (typeof r.id !== 'string' || typeof r.thread_id !== 'string') return [];
      return [{
        id: r.id,
        thread_id: r.thread_id,
        candidate_id: str(r.candidate_id),
        bot: r.bot === 'christy' ? 'christy' : 'lexy',
        job_mapping_id: str(r.job_mapping_id),
        job_title: str(r.job_title),
        topic: (asCode(r.topic) ?? 'other') as WhatsappOpenQuestion['topic'],
        text: str(r.text) ?? '',
        created_at: str(r.created_at) ?? '',
      }];
    });
    return res.json({ items, next_cursor: str(j.next_cursor) } satisfies WhatsappQuestionList);
  }));

  router.post('/questions/:id/dismiss', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.id);
    if (!id.success || body(emptyBody, req) === null) return fail(res, 400, 'invalid_request');
    const j = await store().questionResolve(id.data, 'dismiss', null, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok' });
  }));

  // ── Approved answers ────────────────────────────────────────────────────────────────────────────
  router.get('/answers', requireWhatsappPageReader, safe(async (req, res) => {
    const q = z.object({ archived: z.enum(['true', 'false']).optional() }).strict().safeParse(req.query ?? {});
    if (!q.success) return fail(res, 400, 'invalid_request');
    const j = await store().answersList(q.data.archived === 'true');
    if (j.status === 'not_deployed') return res.json({ items: [], max_active: WHATSAPP_ANSWERS_MAX_ACTIVE } satisfies WhatsappAnswerList);
    if (j.status !== 'ok') return fail(res, 503, 'whatsapp_read_error');
    const items: WhatsappAnswer[] = arr(j.items).flatMap((x) => {
      const r = obj(x);
      if (typeof r.id !== 'string' || typeof r.question !== 'string' || typeof r.answer !== 'string') return [];
      return [{
        id: r.id,
        bot: r.bot === 'christy' || r.bot === 'both' ? r.bot : 'lexy',
        job_mapping_id: str(r.job_mapping_id),
        job_title: str(r.job_title),
        question: r.question,
        answer: r.answer,
        status: r.status === 'archived' ? 'archived' : 'active',
        version: num(r.version),
        updated_at: str(r.updated_at) ?? '',
      }];
    });
    return res.json({ items, max_active: WHATSAPP_ANSWERS_MAX_ACTIVE } satisfies WhatsappAnswerList);
  }));

  router.post('/answers', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(answerBody, req);
    if (b === null) return fail(res, 400, 'invalid_request');
    if (hasContactOrLink(b.question) || hasContactOrLink(b.answer)) return fail(res, 422, 'refused', { code: 'contact_in_text' });
    const s = store();
    const j = await s.answersWrite('add', null, b.bot, b.job_mapping_id, b.question, b.answer, null, actor.id, nowIso());
    const failed = writeFailure(res, j);
    if (failed) return failed;
    const answerId = str(j.id);
    if (b.question_id && answerId) {
      // Best effort: the answer is saved either way; the question stays listed if this fails.
      await s.questionResolve(b.question_id, 'answered', answerId, actor.id, nowIso());
    }
    return res.json({ status: 'ok', id: answerId ?? '', version: num(j.version) } satisfies WhatsappAnswerWriteResponse);
  }));

  router.put('/answers/:id', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.id);
    const b = body(answerEditBody, req);
    if (!id.success || b === null) return fail(res, 400, 'invalid_request');
    if (hasContactOrLink(b.question) || hasContactOrLink(b.answer)) return fail(res, 422, 'refused', { code: 'contact_in_text' });
    const j = await store().answersWrite('edit', id.data, b.bot, b.job_mapping_id, b.question, b.answer, b.expected_version, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok', id: str(j.id) ?? id.data, version: num(j.version) } satisfies WhatsappAnswerWriteResponse);
  }));

  router.post('/answers/:id/archive', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.id);
    if (!id.success || body(emptyBody, req) === null) return fail(res, 400, 'invalid_request');
    const j = await store().answersWrite('archive', id.data, null, null, null, null, null, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok', id: str(j.id) ?? id.data, version: num(j.version) } satisfies WhatsappAnswerWriteResponse);
  }));

  // ── Lexy invites ────────────────────────────────────────────────────────────────────────────────
  router.post('/lexy/invites', requireRole('interviewer'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(inviteBody, req);
    if (b === null || new Set(b.application_link_ids.map((x) => x.toLowerCase())).size !== b.application_link_ids.length) {
      return fail(res, 400, 'invalid_request');
    }
    const ids = b.application_link_ids.map((x) => x.toLowerCase());
    const visible = await visibleLinks(ids, actor);
    if (visible === null) return fail(res, 503, 'whatsapp_write_error');
    const allowed = ids.filter((x) => visible.has(x));
    const results = new Map<string, LexyInviteItemResult>();
    // A link the caller cannot see answers the same as one that does not exist.
    for (const x of ids) {
      if (!visible.has(x)) results.set(x, { application_link_id: x, outcome: 'refused', code: 'not_found', invite_id: null });
    }
    if (allowed.length > 0) {
      const source = b.source ?? (ids.length === 1 ? 'manual' : 'bulk');
      const j = await store().lexyRequest(allowed.map((x) => ({ application_link_id: x })), source, actor.id, booking().publicOn, nowIso());
      if (j.status !== 'ok') {
        if (j.status === 'invalid_request') return fail(res, 400, 'invalid_request');
        return fail(res, 503, 'whatsapp_write_error');
      }
      for (const x of arr(j.items)) {
        const r = obj(x);
        const ref = typeof r.ref === 'string' ? r.ref.toLowerCase() : typeof r.application_link_id === 'string' ? r.application_link_id.toLowerCase() : null;
        if (ref === null || !allowed.includes(ref)) continue;
        // `waiting` (fix F6): Christy is busy on the number; the invite is stored and goes when she is done.
        const outcome = r.result === 'queued' || r.result === 'exists' || r.result === 'waiting' ? r.result : 'refused';
        results.set(ref, {
          application_link_id: ref,
          outcome,
          code: outcome === 'refused' ? asCode(r.code) ?? 'refused' : outcome === 'waiting' ? asCode(r.code) ?? 'christy_in_progress' : null,
          invite_id: str(r.invite_id),
        });
      }
      for (const x of allowed) {
        if (!results.has(x)) results.set(x, { application_link_id: x, outcome: 'refused', code: 'not_answered', invite_id: null });
      }
    }
    return res.json({ results: ids.map((x) => results.get(x)!) } satisfies LexyInviteResponse);
  }));

  router.get('/lexy/eligible', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const q = z.object({ job_mapping_id: UUID, cursor: CURSOR.optional() }).strict().safeParse(req.query ?? {});
    if (!q.success) return fail(res, 400, 'invalid_request');
    const j = await store().lexyEligible(q.data.job_mapping_id, ownerScope(actor), q.data.cursor ?? null, booking().publicOn);
    if (j.status === 'not_deployed') return res.json({ items: [], next_cursor: null } satisfies LexyEligibleList);
    if (j.status !== 'ok') return fail(res, j.status === 'invalid_request' ? 400 : 503, j.status === 'invalid_request' ? 'invalid_request' : 'whatsapp_read_error');
    const out: LexyEligibleList = {
      items: arr(j.items).flatMap((x) => {
        const r = obj(x);
        if (typeof r.application_link_id !== 'string' || typeof r.candidate_id !== 'string') return [];
        return [{
          application_link_id: r.application_link_id,
          candidate_id: r.candidate_id,
          name: str(r.name),
          can_invite: bool(r.can_invite),
          code: asCode(r.code),
        }];
      }),
      next_cursor: str(j.next_cursor),
    };
    if (j.unsupported === 'ai_interview') out.unsupported = 'ai_interview';
    return res.json(out);
  }));

  router.post('/lexy/invites/:inviteId/again', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const id = UUID.safeParse(req.params.inviteId);
    if (!id.success || body(emptyBody, req) === null) return fail(res, 400, 'invalid_request');
    const j = await store().lexyInviteAgain(id.data, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok' });
  }));

  router.post('/lexy/test-numbers', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(testNumberBody, req);
    if (b === null) return fail(res, 400, 'invalid_request');
    // Only the digest leaves this handler (the same sha256 of the E.164 text 0216 stores).
    const digest = createHash('sha256').update(b.phone, 'utf8').digest('hex');
    const j = await store().lexyTestNumber('add', digest, b.expected_version, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok', count: num(j.count), version: num(j.version) } satisfies LexyTestNumbersResponse);
  }));

  router.post('/lexy/test-numbers/clear', requireRole('admin'), safe(async (req, res) => {
    const actor = actorOf(req)!;
    const b = body(versionBody, req);
    if (b === null) return fail(res, 400, 'invalid_request');
    const j = await store().lexyTestNumber('clear', null, b.expected_version, actor.id, nowIso());
    return writeFailure(res, j) ?? res.json({ status: 'ok', count: num(j.count), version: num(j.version) } satisfies LexyTestNumbersResponse);
  }));

  return router;
}

export const whatsappStaffRouter = createWhatsappStaffRouter();
