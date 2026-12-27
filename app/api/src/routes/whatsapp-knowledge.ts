/**
 * routes/whatsapp-knowledge.ts: the "Bot knowledge" page's API (M057), mounted at /api/bot-knowledge behind
 * staff sign-in. The JSON is in routes/whatsapp-knowledge-types.ts.
 *
 * Access (owner 2026-12-23 00:30, "make it hidden"): ADMIN ONLY until an admin turns on `ta_access` in the
 * settings row. Router-wide, before every route, GET included:
 *   1. requireRole('interviewer') (admits interviewer and admin); a shared view-only visitor gets 403 too;
 *   2. admin: passes;
 *   3. interviewer: passes only when `settings.ta_access` is true (one settings read per request); false, a
 *      missing row or a failed read: 403 with the requireRole body.
 *   PUT /settings is admin only in every case (and SQL checks again). The TA rules (one-job items only; pay
 *   and all-jobs items need an admin) are enforced in SQL (forbidden_scope) whatever the API does.
 * Viewers never reach these routes: candidates' question words are shown here.
 *
 * Env arm WHATSAPP_KNOWLEDGE_ENABLED (default on; "false" switches off), after the gate: GET /overview answers
 * `{armed:false}` with no further database call, every other route 503 `not_armed`.
 *
 * Every write runs the save-time text check (integrations/whatsapp/knowledge-check.ts) before the RPC, and
 * "Make live" checks the working copy again. Errors never echo input; nothing here logs a text or a name.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { createWhatsappChatRunner } from '../integrations/whatsapp/chat.js';
import { loadWhatsappConfig, sourcesArmed, type WhatsappConfig } from '../integrations/whatsapp/config.js';
import {
  KNOWLEDGE_BODY_MAX,
  KNOWLEDGE_HEADINGS,
  KNOWLEDGE_MAX_CHARS,
  KNOWLEDGE_MAX_ITEMS,
  KNOWLEDGE_PAY_BODY_MAX,
  KNOWLEDGE_QUESTION_MAX,
  knowledgeWebsite,
  type KnowledgeHeading,
} from '../integrations/whatsapp/knowledge.js';
import {
  checkKnowledgeText,
  cleanKnowledgeText,
  KNOWLEDGE_BLOCK_MESSAGES,
  KNOWLEDGE_CANDIDATE_NAME_MESSAGE,
  KNOWLEDGE_WRONG_HEADING_INTERVIEW,
  type KnowledgeBlockReason,
} from '../integrations/whatsapp/knowledge-check.js';
import { createSupabaseKnowledgeStore, type KnowledgeRole, type KnowledgeStore } from '../integrations/whatsapp/knowledge-store.js';
import { runKnowledgeTry } from '../integrations/whatsapp/knowledge-try.js';
import type { DeepseekRunner } from '../lib/deepseek.js';
import { createSupabaseSourceStore, type SourceStore, type SourceTurnStore } from '../integrations/whatsapp/source-store.js';
import { hasRoleAtLeast, requireRole } from '../lib/rbac.js';
import { supabase } from '../lib/supabase.js';
import { createSupabaseWhatsappStaffStore } from '../integrations/whatsapp/store.js';
import type { Json } from '../integrations/whatsapp/store.js';
import type {
  KnowledgeBlock,
  KnowledgeError,
  KnowledgeHistory,
  KnowledgeItem,
  KnowledgeItemList,
  KnowledgeOverview,
  KnowledgeQuestionGroup,
  KnowledgeQuestionList,
  KnowledgeQuestionWords,
  KnowledgeRevision,
  KnowledgeSettings,
} from './whatsapp-knowledge-types.js';
import type { SourcesSummary } from './whatsapp-sources-types.js';

export interface WhatsappKnowledgeRouterDeps {
  store?: () => KnowledgeStore;
  config?: () => WhatsappConfig;
  /** M067: the count of the Sources tab in the overview (admins only, WHATSAPP_SOURCES_ENABLED). */
  sources?: () => Pick<SourceStore, 'overview'>;
  /** M067: Try it's read of the sources (admins only, the same switch). */
  sourceTries?: () => Pick<SourceTurnStore, 'tryPages'>;
  clock?: () => Date;
  /** Try it's own runner (its own breaker); default created lazily once per process. */
  tryRunner?: () => Pick<DeepseekRunner, 'runDeepseek'>;
  /** M066: is the "Natural chat" switch on (0260)? Asked only while WHATSAPP_NATURAL_ENABLED is on. */
  naturalOn?: () => Promise<boolean>;
  /** M066 release C: is "Hinglish replies" on as well? Asked only while natural chat is on. */
  naturalHinglishOn?: () => Promise<boolean>;
}

/** Teach lists the unanswered questions of the last 30 days. */
export const KNOWLEDGE_QUESTIONS_WINDOW_DAYS = 30;

const UUID = z.string().uuid();
const VERSION = z.number().int().min(0).max(2_147_483_647);
const CURSOR = z.string().regex(/^[A-Za-z0-9_\-:.=+/]{1,200}$/);
/**
 * Fix round (review M5 and the database fix round, item 3): a text is CLEANED before it is checked and saved
 * (`cleanKnowledgeText`: control, zero-width, direction and bidi characters removed, as 0238's
 * whatsapp_knowledge_text_has_hidden refuses them; U+200C / U+200D kept for Indian scripts), so what is saved
 * is the clean text and SQL never sees one. Lengths count the clean text.
 */
const TEXT = (max: number) => z.string().max(max * 2).transform(cleanKnowledgeText).pipe(z.string().min(1).max(max));
const HEADING = z.enum(KNOWLEDGE_HEADINGS as unknown as [KnowledgeHeading, ...KnowledgeHeading[]]);
const BOT = z.enum(['christy', 'lexy', 'both']);
/** A question: null or text up to 300; an empty one is a note (null). */
const QUESTION = z.union([z.null(), z.string().max(KNOWLEDGE_QUESTION_MAX * 2)])
  .transform((q) => (q === null ? null : cleanKnowledgeText(q) === '' ? null : cleanKnowledgeText(q)))
  .refine((q) => q === null || Array.from(q).length <= KNOWLEDGE_QUESTION_MAX);

const itemFields = {
  bot: BOT,
  job_mapping_id: UUID.nullable(),
  heading: HEADING,
  question: QUESTION,
  body: TEXT(KNOWLEDGE_BODY_MAX),
};
const payBodyOk = (b: { heading: KnowledgeHeading; body: string }) => b.heading !== 'pay' || Array.from(b.body).length <= KNOWLEDGE_PAY_BODY_MAX;
const writeBody = z.object({ ...itemFields, source_question_id: UUID.nullable().optional() }).strict().refine(payBodyOk);
const editBody = z.object({ ...itemFields, expected_version: VERSION }).strict().refine(payBodyOk);
const versionBody = z.object({ expected_version: VERSION }).strict();
const restoreBody = z.object({ revision_id: UUID, expected_version: VERSION }).strict();
const checkBody = z.object({ heading: HEADING, bot: BOT, question: QUESTION, body: z.string().max(KNOWLEDGE_BODY_MAX * 2) }).strict();
const emptyBody = z.object({}).strict();
const settingsBody = z.object({
  enabled: z.boolean(),
  pay_allowed: z.boolean(),
  website: z.string().max(400).nullable(),
  ta_access: z.boolean(),
  expected_version: VERSION,
}).strict();
const tryBody = z.object({
  bot: z.enum(['christy', 'lexy']),
  job_mapping_id: UUID.nullable(),
  use: z.enum(['draft', 'live']),
  christy_situation: z.enum(['warm_before_call', 'cold_waiting', 'cold_said_yes']).optional(),
  tap: z.boolean().optional(),
  lexy_status: z.enum(['not_booked', 'booked', 'interviewed']).optional(),
  chat: z.array(z.object({ from: z.enum(['candidate', 'bot']), text: TEXT(1_000) }).strict()).min(1).max(10),
}).strict()
  .refine((b) => b.chat[b.chat.length - 1]?.from === 'candidate')
  .refine((b) => (b.bot === 'christy' ? b.christy_situation !== undefined : b.lexy_status !== undefined));
const listQuery = z.object({
  bot: z.enum(['christy', 'lexy']).optional(),
  job: UUID.optional(),
  archived: z.enum(['0', '1', 'true', 'false']).optional(),
}).strict();
const historyQuery = z.object({ cursor: CURSOR.optional(), limit: z.string().regex(/^\d{1,3}$/).optional() }).strict();
const questionsQuery = z.object({ bot: z.enum(['christy', 'lexy']).optional(), job: UUID.optional() }).strict();

const LIMITS = Object.freeze({
  max_items: KNOWLEDGE_MAX_ITEMS,
  max_chars: KNOWLEDGE_MAX_CHARS,
  body_max: KNOWLEDGE_BODY_MAX,
  pay_body_max: KNOWLEDGE_PAY_BODY_MAX,
  question_max: KNOWLEDGE_QUESTION_MAX,
});

/** requireRole's 403 body, word for word (the gate answers like it). */
const FORBIDDEN_BODY = Object.freeze({ error: Object.freeze({ type: 'authorization_error', message: 'Insufficient permissions' }) });

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const bool = (v: unknown): boolean => v === true;
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const oneOf = <T extends string>(v: unknown, list: readonly T[], fallback: T): T => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : fallback);

const BOTS = ['christy', 'lexy', 'both'] as const;
const STATUSES = ['draft', 'live', 'archived'] as const;
const KINDS = ['note', 'qa'] as const;
const TOPICS = ['salary', 'location', 'work_hours', 'job_details', 'company', 'interview', 'booking', 'process', 'other'] as const;
const ACTIONS = ['create', 'edit', 'make_live', 'archive', 'restore'] as const;
const WHATS = ['item', 'job', 'revision', 'question'] as const;

function fail(res: Response, http: number, error: KnowledgeError['error'], extra: Omit<KnowledgeError, 'error'> = {}): Response {
  return res.status(http).json({ error, ...extra } satisfies KnowledgeError);
}

function blockOf(reason: string, field: unknown, heading?: string, fromSql = false): KnowledgeBlock | null {
  if (!(reason in KNOWLEDGE_BLOCK_MESSAGES)) return null;
  const r = reason as KnowledgeBlockReason;
  // Database fix round, item 2: SQL's own person_name is always the source candidate's name.
  if (fromSql && r === 'person_name') {
    return { reason: r, field: field === 'question' ? 'question' : 'body', message: KNOWLEDGE_CANDIDATE_NAME_MESSAGE, about: 'candidate_name' };
  }
  return {
    reason: r,
    field: field === 'question' ? 'question' : 'body',
    message: r === 'wrong_heading' && heading === 'the_interview' ? KNOWLEDGE_WRONG_HEADING_INTERVIEW : KNOWLEDGE_BLOCK_MESSAGES[r],
  };
}

/** A SQL status as an HTTP answer; null when it is ok. Never echoes input. */
function sqlFailure(res: Response, j: Json, what: KnowledgeError['what'] = 'item', heading?: string): Response | null {
  const status = String(j.status);
  if (status === 'ok') return null;
  switch (status) {
    case 'invalid_request':
      return fail(res, 400, 'invalid_request', j.field === 'website' ? { field: 'website' } : {});
    case 'forbidden':
      return fail(res, 403, 'admin_only');
    case 'forbidden_scope':
      return fail(res, 403, 'forbidden_scope', { needs: 'admin' });
    case 'not_found':
      return fail(res, 404, 'not_found', { what: oneOf(j.what, WHATS, what ?? 'item') });
    case 'version_conflict':
      return fail(res, 409, 'version_conflict', typeof j.version === 'number' ? { version: j.version } : {});
    case 'invalid_state':
      return fail(res, 409, 'invalid_state');
    case 'blocked_text': {
      const reasons = arr(j.reasons)
        .map((r) => (typeof r === 'string' ? blockOf(r, 'body', heading, true) : blockOf(String(obj(r).reason), obj(r).field, heading)))
        .filter((b): b is KnowledgeBlock => b !== null);
      return fail(res, 422, 'blocked_text', { reasons });
    }
    case 'over_limit': {
      const extra: Omit<KnowledgeError, 'error'> = {
        reason: j.reason === 'pool' ? 'pool' : 'too_many_items',
        max_items: typeof j.max_items === 'number' ? j.max_items : j.reason === 'pool' ? KNOWLEDGE_MAX_ITEMS : 500,
      };
      if (j.bot === 'christy' || j.bot === 'lexy') extra.bot = j.bot;
      if (j.reason === 'pool') extra.job_mapping_id = str(j.job_mapping_id);
      if (typeof j.items === 'number') extra.items = j.items;
      if (typeof j.chars === 'number') extra.chars = j.chars;
      if (typeof j.max_chars === 'number') extra.max_chars = j.max_chars;
      return fail(res, 422, 'over_limit', extra);
    }
    default:
      // db_error, not_deployed, bad_answer and anything unknown.
      return fail(res, 503, 'knowledge_unavailable');
  }
}

function settingsOf(raw: unknown): KnowledgeSettings {
  const s = obj(raw);
  return {
    enabled: bool(s.enabled),
    pay_allowed: bool(s.pay_allowed),
    website: knowledgeWebsite(s.website),
    ta_access: bool(s.ta_access),
    version: num(s.version),
    updated_at: str(s.updated_at),
    updated_by_name: str(s.updated_by_name),
  };
}

const OFF_SETTINGS: KnowledgeSettings = Object.freeze({
  enabled: false, pay_allowed: false, website: null, ta_access: false, version: 0, updated_at: null, updated_by_name: null,
});

function itemOf(raw: unknown): KnowledgeItem {
  const i = obj(raw);
  const live = i.live === null || i.live === undefined ? null : obj(i.live);
  return {
    id: String(i.id ?? ''),
    bot: oneOf(i.bot, BOTS, 'both'),
    job_mapping_id: str(i.job_mapping_id),
    job_title: str(i.job_title),
    heading: oneOf(i.heading, KNOWLEDGE_HEADINGS, 'other'),
    kind: oneOf(i.kind, KINDS, i.question === null || i.question === undefined ? 'note' : 'qa'),
    question: str(i.question),
    body: String(i.body ?? ''),
    status: oneOf(i.status, STATUSES, 'draft'),
    version: num(i.version),
    live: live === null ? null : {
      bot: oneOf(live.bot, BOTS, 'both'),
      job_mapping_id: str(live.job_mapping_id),
      heading: oneOf(live.heading, KNOWLEDGE_HEADINGS, 'other'),
      kind: oneOf(live.kind, KINDS, live.question === null || live.question === undefined ? 'note' : 'qa'),
      question: str(live.question),
      body: String(live.body ?? ''),
      at: String(live.at ?? ''),
      by_name: str(live.by_name),
    },
    has_changes: bool(i.has_changes),
    needs_admin: bool(i.needs_admin),
    source_question_id: str(i.source_question_id),
    created_at: String(i.created_at ?? ''),
    updated_at: String(i.updated_at ?? ''),
    updated_by_name: str(i.updated_by_name),
  };
}

function revisionOf(raw: unknown): KnowledgeRevision {
  const r = obj(raw);
  const prev = r.previous === null || r.previous === undefined ? null : obj(r.previous);
  return {
    id: String(r.id ?? ''),
    item_id: String(r.item_id ?? ''),
    item_version: num(r.item_version),
    action: oneOf(r.action, ACTIONS, 'edit'),
    at: String(r.at ?? ''),
    actor_name: str(r.actor_name),
    bot: oneOf(r.bot, BOTS, 'both'),
    job_mapping_id: str(r.job_mapping_id),
    job_title: str(r.job_title),
    heading: oneOf(r.heading, KNOWLEDGE_HEADINGS, 'other'),
    question: str(r.question),
    body: String(r.body ?? ''),
    status: oneOf(r.status, STATUSES, 'draft'),
    restored_from: str(r.restored_from),
    previous: prev === null ? null : { question: str(prev.question), body: String(prev.body ?? '') },
  };
}

/** A question group with only the listed keys: never a thread id, a candidate id or the candidate's words. */
function groupOf(raw: unknown): KnowledgeQuestionGroup {
  const g = obj(raw);
  return {
    topic: oneOf(g.topic, TOPICS, 'other'),
    heading: oneOf(g.heading, KNOWLEDGE_HEADINGS, 'other'),
    count: num(g.count),
    candidates: num(g.candidates),
    christy: num(g.christy),
    lexy: num(g.lexy),
    last_at: String(g.last_at ?? ''),
    questions: arr(g.questions).map((q) => {
      const r = obj(q);
      return {
        id: String(r.id ?? ''),
        bot: oneOf(r.bot, ['christy', 'lexy'] as const, 'christy'),
        job_mapping_id: str(r.job_mapping_id),
        job_title: str(r.job_title),
        created_at: String(r.created_at ?? ''),
      };
    }),
  };
}

/** The admin's website as SQL stores it: trimmed, scheme and host lower-cased; '' is none. Null: not valid. */
export function normalizeWebsite(raw: string | null): { ok: true; value: string | null } | { ok: false } {
  if (raw === null) return { ok: true, value: null };
  const t = raw.trim();
  if (t === '') return { ok: true, value: null };
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(.*)$/.exec(t);
  if (m === null) return { ok: false };
  const value = `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3]}`;
  if (knowledgeWebsite(value) !== value) return { ok: false };
  // Database fix round, item 5 (as 0238 refuses them): a punycode label (a look-alike name), a host whose last
  // part is all digits (an IP address), and "//" after the host.
  if (/^https:\/\/(?:[^/]*\.)?xn--/.test(value) || /^https:\/\/[^/]*\.[0-9]+(?:\/|$)/.test(value) || /^https:\/\/.+\/\//.test(value)) return { ok: false };
  return { ok: true, value };
}

let lazyTryRunner: Pick<DeepseekRunner, 'runDeepseek'> | null = null;
/** Try it's runner: its own breaker, never the bots' shared WhatsApp runner. Created once per process. */
function defaultTryRunner(): Pick<DeepseekRunner, 'runDeepseek'> {
  if (lazyTryRunner === null) lazyTryRunner = createWhatsappChatRunner();
  return lazyTryRunner;
}

export function createWhatsappKnowledgeRouter(deps: WhatsappKnowledgeRouterDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? (() => createSupabaseKnowledgeStore(supabase as unknown as SupabaseClient));
  const config = deps.config ?? (() => loadWhatsappConfig(process.env));
  const sources = deps.sources ?? (() => createSupabaseSourceStore(supabase as unknown as SupabaseClient));
  const sourceTries = deps.sourceTries ?? (() => createSupabaseSourceStore(supabase as unknown as SupabaseClient));
  const clock = deps.clock ?? (() => new Date());
  const tryRunner = deps.tryRunner ?? defaultTryRunner;
  const naturalSwitch = async (key: 'natural_on' | 'natural_hinglish_on'): Promise<boolean> => {
    const staff = createSupabaseWhatsappStaffStore(supabase as unknown as SupabaseClient);
    const j = await staff.naturalSwitchState?.();
    return j?.status === 'ok' && j[key] === true;
  };
  const naturalOn = deps.naturalOn ?? (() => naturalSwitch('natural_on'));
  const naturalHinglishOn = deps.naturalHinglishOn ?? (() => naturalSwitch('natural_hinglish_on'));
  const nowIso = () => clock().toISOString();

  // Every handler is wrapped: an unexpected throw is a closed 503, never a stack or an input echo.
  const safe = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, _next: NextFunction): void => {
      fn(req, res).catch(() => {
        if (!res.headersSent) fail(res, 503, 'knowledge_unavailable');
      });
    };
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
    const r = schema.safeParse(value ?? {});
    return r.success ? r.data : null;
  };
  const roleOf = (req: Request): KnowledgeRole => (req.authUser?.appRole === 'admin' ? 'admin' : 'interviewer');
  const actorOf = (req: Request): string => String(req.authUser?.id ?? '');

  // 1. Interviewer and admin only; a viewer and a shared view-only visitor never pass (GET included).
  router.use(requireRole('interviewer'));
  // 2-3. Admin passes; an interviewer only while an admin has turned on ta_access (one read per request).
  router.use((req: Request, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    if (!user || user.shared === true || (user.appRole !== 'admin' && user.appRole !== 'interviewer')) {
      res.status(403).json(FORBIDDEN_BODY);
      return;
    }
    if (user.appRole === 'admin') {
      next();
      return;
    }
    Promise.resolve()
      .then(() => store().settingsRead())
      .then((s) => s.status === 'ok' && obj(s.settings).ta_access === true, () => false)
      .then((open) => {
        if (open) next();
        else res.status(403).json(FORBIDDEN_BODY);
      })
      .catch(() => {
        if (!res.headersSent) res.status(403).json(FORBIDDEN_BODY);
      });
  });
  // The env arm, after the gate: off, the overview says so and every other route is closed.
  router.use((req: Request, res: Response, next: NextFunction): void => {
    if (config().knowledgeEnabled === true) {
      next();
      return;
    }
    if (req.method === 'GET' && req.path === '/overview') {
      res.json({ armed: false } satisfies KnowledgeOverview);
      return;
    }
    fail(res, 503, 'not_armed');
  });

  /**
   * M067: `{ sources }` for an admin while the Sources switch is on, else nothing at all (no database call). A
   * count that cannot be read is null and never costs the page its overview.
   */
  const sourcesPart = async (req: Request): Promise<{ sources?: SourcesSummary }> => {
    if (config().sourcesEnabled !== true || !hasRoleAtLeast(req.authUser?.appRole, 'admin')) return {};
    const r = await sources().overview(nowIso());
    if (r.ok) {
      return { sources: {
        armed: true, deployed: true, enabled: r.switches.enabled, in_use: r.switches.in_use,
        waiting: r.waiting, needs_review: r.needs_review, page_changed: r.page_changed, cannot_check: r.cannot_check,
      } };
    }
    return { sources: {
      armed: true, deployed: r.status !== 'not_deployed', enabled: false, in_use: false, waiting: null, needs_review: null, page_changed: null, cannot_check: null,
    } };
  };

  router.get('/overview', safe(async (req, res) => {
    const role = roleOf(req);
    const [j, part] = await Promise.all([store().overview(nowIso()), sourcesPart(req)]);
    if (j.status === 'not_deployed') {
      return res.json({
        armed: true, deployed: false, role, settings: { ...OFF_SETTINGS },
        counts: { draft: 0, live: 0, live_with_changes: 0, archived: 0 },
        jobs: [], pools: [], limits: { ...LIMITS }, open_questions: 0,
        ...part,
      } satisfies KnowledgeOverview);
    }
    if (sqlFailure(res, j)) return;
    const counts = obj(j.counts);
    return res.json({
      armed: true,
      deployed: true,
      role,
      settings: settingsOf(j.settings),
      counts: { draft: num(counts.draft), live: num(counts.live), live_with_changes: num(counts.live_with_changes), archived: num(counts.archived) },
      jobs: arr(j.jobs).map((x) => {
        const r = obj(x);
        return { id: String(r.id ?? ''), name: String(r.name ?? ''), status: String(r.status ?? '') };
      }),
      pools: arr(j.pools).map((x) => {
        const r = obj(x);
        return { bot: oneOf(r.bot, ['christy', 'lexy'] as const, 'christy'), job_mapping_id: str(r.job_mapping_id), items: num(r.items), chars: num(r.chars) };
      }),
      limits: { ...LIMITS },
      open_questions: num(j.open_questions),
      ...part,
    } satisfies KnowledgeOverview);
  }));

  router.get('/items', safe(async (req, res) => {
    const q = parse(listQuery, req.query);
    if (q === null) return fail(res, 400, 'invalid_request');
    const j = await store().list(q.bot ?? null, q.job ?? null, q.archived === '1' || q.archived === 'true');
    if (sqlFailure(res, j)) return;
    const items = arr(j.items).map(itemOf);
    return res.json({ items, total: typeof j.total === 'number' ? j.total : items.length } satisfies KnowledgeItemList);
  }));

  router.post('/items', safe(async (req, res) => {
    const b = parse(writeBody, req.body);
    if (b === null) return fail(res, 400, 'invalid_request');
    const blocked = checkKnowledgeText({ heading: b.heading, bot: b.bot, question: b.question, body: b.body });
    if (blocked.length > 0) return fail(res, 422, 'blocked_text', { reasons: blocked });
    const j = await store().save({
      id: null, bot: b.bot, jobMappingId: b.job_mapping_id, heading: b.heading, question: b.question, body: b.body,
      sourceQuestionId: b.source_question_id ?? null, expectedVersion: null,
    }, actorOf(req), nowIso());
    if (sqlFailure(res, j, 'job', b.heading)) return;
    return res.status(201).json({ item: itemOf(j.item) });
  }));

  router.put('/items/:id', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const b = parse(editBody, req.body);
    if (id === null || b === null) return fail(res, 400, 'invalid_request');
    const blocked = checkKnowledgeText({ heading: b.heading, bot: b.bot, question: b.question, body: b.body });
    if (blocked.length > 0) return fail(res, 422, 'blocked_text', { reasons: blocked });
    const j = await store().save({
      id, bot: b.bot, jobMappingId: b.job_mapping_id, heading: b.heading, question: b.question, body: b.body,
      sourceQuestionId: null, expectedVersion: b.expected_version,
    }, actorOf(req), nowIso());
    if (sqlFailure(res, j, 'item', b.heading)) return;
    return res.json({ item: itemOf(j.item) });
  }));

  router.post('/items/:id/live', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const b = parse(versionBody, req.body);
    if (id === null || b === null) return fail(res, 400, 'invalid_request');
    const s = store();
    // The rules may have changed since the save: the working copy is checked again before it goes live.
    const found = await s.item(id);
    if (sqlFailure(res, found, 'item')) return;
    const working = itemOf(found.item);
    // Fix round (review M3): the text checked must be the text the caller saw; an edit since then is a conflict.
    if (working.version !== b.expected_version) return fail(res, 409, 'version_conflict', { version: working.version });
    const blocked = checkKnowledgeText({ heading: working.heading, bot: working.bot, question: working.question, body: working.body });
    if (blocked.length > 0) return fail(res, 422, 'blocked_text', { reasons: blocked });
    const j = await s.makeLive(id, b.expected_version, actorOf(req), roleOf(req), nowIso());
    if (sqlFailure(res, j, 'item', working.heading)) return;
    return res.json({ item: itemOf(j.item), ...(j.unchanged === true ? { unchanged: true as const } : {}) });
  }));

  router.post('/items/:id/archive', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const b = parse(versionBody, req.body);
    if (id === null || b === null) return fail(res, 400, 'invalid_request');
    const j = await store().archive(id, b.expected_version, actorOf(req), roleOf(req), nowIso());
    if (sqlFailure(res, j, 'item')) return;
    return res.json({ item: itemOf(j.item) });
  }));

  router.post('/items/:id/restore', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const b = parse(restoreBody, req.body);
    if (id === null || b === null) return fail(res, 400, 'invalid_request');
    const j = await store().restore(id, b.revision_id, b.expected_version, actorOf(req), nowIso());
    if (sqlFailure(res, j, 'item')) return;
    return res.json({ item: itemOf(j.item) });
  }));

  const history = async (req: Request, res: Response, itemId: string | null) => {
    const q = parse(historyQuery, req.query);
    if (q === null) return fail(res, 400, 'invalid_request');
    const limit = q.limit === undefined ? 50 : Math.min(100, Math.max(1, Number(q.limit)));
    const j = await store().history(itemId, q.cursor ?? null, limit);
    if (sqlFailure(res, j, 'item')) return;
    return res.json({ items: arr(j.items).map(revisionOf), next_cursor: str(j.next_cursor) } satisfies KnowledgeHistory);
  };
  router.get('/items/:id/history', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    if (id === null) return fail(res, 400, 'invalid_request');
    return history(req, res, id);
  }));
  router.get('/history', safe(async (req, res) => history(req, res, null)));

  // The editor's live check: no write, no RPC.
  router.post('/check', safe(async (req, res) => {
    const b = parse(checkBody, req.body);
    if (b === null) return fail(res, 400, 'invalid_request');
    return res.json({ blocked: checkKnowledgeText({ heading: b.heading, bot: b.bot, question: b.question, body: b.body }) });
  }));

  router.get('/questions', safe(async (req, res) => {
    const q = parse(questionsQuery, req.query);
    if (q === null) return fail(res, 400, 'invalid_request');
    const since = new Date(clock().getTime() - KNOWLEDGE_QUESTIONS_WINDOW_DAYS * 86_400_000).toISOString();
    const j = await store().questions(q.bot ?? null, q.job ?? null, since);
    if (sqlFailure(res, j, 'question')) return;
    const groups = arr(j.groups).map(groupOf);
    return res.json({ since: str(j.since) ?? since, total: num(j.total), groups } satisfies KnowledgeQuestionList);
  }));

  router.get('/questions/:id/words', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    if (id === null) return fail(res, 400, 'invalid_request');
    const j = await store().questionWords(id, actorOf(req), nowIso());
    if (sqlFailure(res, j, 'question')) return;
    return res.json({
      id: String(j.id ?? id),
      bot: oneOf(j.bot, ['christy', 'lexy'] as const, 'christy'),
      topic: oneOf(j.topic, TOPICS, 'other'),
      heading: oneOf(j.heading, KNOWLEDGE_HEADINGS, 'other'),
      job_title: str(j.job_title),
      created_at: String(j.created_at ?? ''),
      text: str(j.text),
    } satisfies KnowledgeQuestionWords);
  }));

  router.post('/questions/:id/dismiss', safe(async (req, res) => {
    const id = parse(UUID, req.params.id);
    if (id === null || parse(emptyBody, req.body) === null) return fail(res, 400, 'invalid_request');
    const j = await store().questionDismiss(id, actorOf(req), nowIso());
    if (sqlFailure(res, j, 'question')) return;
    return res.json({ ok: true });
  }));

  router.put('/settings', safe(async (req, res) => {
    // Admin only in every case (SQL checks again).
    if (req.authUser?.appRole !== 'admin') return fail(res, 403, 'admin_only');
    const b = parse(settingsBody, req.body);
    if (b === null) return fail(res, 400, 'invalid_request');
    const website = normalizeWebsite(b.website);
    if (!website.ok) return fail(res, 400, 'invalid_request', { field: 'website' });
    const j = await store().settingsWrite(b.enabled, b.pay_allowed, website.value, b.ta_access, b.expected_version, actorOf(req), 'admin', nowIso());
    if (sqlFailure(res, j)) return;
    return res.json({ settings: settingsOf(j.settings) });
  }));

  router.post('/try', safe(async (req, res) => {
    const b = parse(tryBody, req.body);
    if (b === null) return fail(res, 400, 'invalid_request');
    const s = store();
    // Try it gets reads only (the items, and the approved answers the worker would read): it cannot write.
    const c = config();
    // M066: the page shows the fallback words candidates get now; a failed read shows today's.
    const natural = c.naturalEnabled && await naturalOn().catch(() => false);
    const hinglish = natural && await naturalHinglishOn().catch(() => false);
    const out = await runKnowledgeTry(b, {
      store: { tryItems: (bot, job, drafts) => s.tryItems(bot, job, drafts) },
      runner: tryRunner(),
      // The sender adds the handoff contact to the fixed no-detail and fallback lines; Try it shows them the same.
      handoffContact: c.handoffContact,
      natural,
      ...(hinglish ? { hinglish } : {}),
      // M067 (S20, S25): drafts or live text of the sources, for an admin while Sources is on for this server.
      ...(sourcesArmed(c) && hasRoleAtLeast(req.authUser?.appRole, 'admin')
        ? { pages: (bot, job, drafts) => sourceTries().tryPages(bot, job, drafts) }
        : {}),
      // Quality round: the staff-approved answers the worker would send (read only).
      ...(typeof s.answersList === 'function' ? { answers: () => (s.answersList as () => Promise<Json>)() } : {}),
    });
    if ('error' in out) return out.error === 'not_found' ? fail(res, 404, 'not_found', { what: 'job' }) : fail(res, 503, 'knowledge_unavailable');
    return res.json(out);
  }));

  return router;
}

export const whatsappKnowledgeRouter = createWhatsappKnowledgeRouter();
