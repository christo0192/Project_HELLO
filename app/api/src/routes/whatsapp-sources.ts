/**
 * routes/whatsapp-sources.ts: the "Sources" tab of Bot knowledge (M067), mounted at /api/bot-knowledge/sources
 * BEFORE the Bot knowledge router. The JSON is in routes/whatsapp-sources-types.ts.
 *
 * Access: ADMINS ONLY, reads included, whatever `ta_access` says (ruling S20); SQL checks it again. After the
 * gate comes the server switch: 503 `not_armed` while WHATSAPP_SOURCES_ENABLED is off (or Bot knowledge itself
 * is), without a database call and without reading an upload. 503 `not_deployed` while 0259 is not applied.
 *
 * Add and Read again answer 202 at once; the reading runs in integrations/whatsapp/source-queue.ts. A place in
 * that queue is taken before anything is saved, so a full queue saves nothing.
 *
 * Every decision about versions, limits and states is in SQL. Nothing here logs, and no answer repeats an
 * address, a file name or a text of the request.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import multer from 'multer';
import { z } from 'zod';
import { loadWhatsappConfig, type WhatsappConfig } from '../integrations/whatsapp/config.js';
import { cleanKnowledgeText } from '../integrations/whatsapp/knowledge-check.js';
import { SOURCE_QUEUE_MAX_WAITING, sharedSourceQueue, type SourceQueue, type SourceQueuePlace } from '../integrations/whatsapp/source-queue.js';
import { SOURCE_FILE_MAX_BYTES, SOURCE_PAGE_MAX_BYTES } from '../integrations/whatsapp/source-read.js';
import { sourceIntake, sourceReader, type SourceIntake } from '../integrations/whatsapp/source-reader.js';
import { createSupabaseSourceStore, type SourceRefusal, type SourceStore } from '../integrations/whatsapp/source-store.js';
import { requireRole } from '../lib/rbac.js';
import { supabase } from '../lib/supabase.js';
import type { SourceDetail, SourceError, SourceList, SourceRow } from './whatsapp-sources-types.js';

export interface WhatsappSourcesRouterDeps {
  store?: () => SourceStore;
  config?: () => Pick<WhatsappConfig, 'sourcesEnabled' | 'knowledgeEnabled'>;
  queue?: () => SourceQueue;
  intake?: SourceIntake;
  clock?: () => Date;
}

/** Readings one person may start in an hour (links, files and Read again together; the bucket is in app.ts). */
export const SOURCE_READS_PER_HOUR = 10;
const LABEL_MAX = 120;
const URL_MAX = 2_000;

/** The tab is open: its own server switch, on a page that is itself open. */
export const sourcesArmed = (c: Pick<WhatsappConfig, 'sourcesEnabled' | 'knowledgeEnabled'>): boolean =>
  c.sourcesEnabled === true && c.knowledgeEnabled === true;

const ID = z.string().uuid();
const VERSION = z.number().int().min(0).max(2_147_483_647);
const BOT = z.enum(['christy', 'lexy', 'both']);
/** A name as it is saved: cleaned like a note, on one line. Empty or missing: null, and a name is made. */
const LABEL = z.string().max(LABEL_MAX * 4).optional()
  .transform((v) => cleanKnowledgeText(v ?? '').replace(/\s+/g, ' '))
  .refine((v) => Array.from(v).length <= LABEL_MAX)
  .transform((v) => (v === '' ? null : v));

const linkBody = z.object({ url: z.string().min(1).max(URL_MAX * 2), label: LABEL, bot: BOT, job_mapping_id: ID.nullable() }).strict();
const fileFields = z.object({ bot: BOT, job_mapping_id: z.union([z.literal('all').transform(() => null), ID]), label: LABEL }).strict();
const newCopyFields = z.object({ source_id: ID }).strict();
const emptyBody = z.object({}).strict();
const versionBody = z.object({ expected_version: VERSION }).strict();
const waitingBody = z.object({ waiting_version_id: ID, expected_version: VERSION }).strict();
const sectionBody = waitingBody.extend({ use: z.boolean() }).strict();
const jobBody = z.object({ job_mapping_id: ID, expected_version: VERSION }).strict();
const switchBody = z.object({ enabled: z.boolean(), expected_version: VERSION }).strict();
const listQuery = z.object({ archived: z.enum(['0', '1', 'true', 'false']).optional() }).strict();
const deleteQuery = z.object({ expected_version: z.string().regex(/^\d{1,9}$/).transform(Number) }).strict();

const FIELDS: ReadonlySet<string> = new Set(['kind', 'bot', 'label', 'url', 'file', 'file_label', 'job_mapping_id', 'sections', 'source_id', 'expected_version', 'waiting_version_id', 'use', 'enabled']);
const WHATS = ['source', 'section', 'job'] as const;

function fail(res: Response, http: number, error: SourceError['error'], extra: Omit<SourceError, 'error'> = {}): void {
  res.status(http).json({ error, ...extra } satisfies SourceError);
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const code = (v: unknown): string | null => (typeof v === 'string' && /^[a-z_]{1,40}$/.test(v) ? v : null);

/** A refusal of the database as an HTTP answer: only the listed fields, never the request. */
function refuse(res: Response, r: SourceRefusal): void {
  const n = (key: string): Record<string, number> => (typeof r[key] === 'number' ? { [key]: r[key] as number } : {});
  switch (r.status) {
    case 'invalid_request': {
      const field = str(r.field);
      return fail(res, 400, 'invalid_request', field !== null && FIELDS.has(field) ? { field: field === 'file_label' ? 'file' : field } : {});
    }
    case 'forbidden': return fail(res, 403, 'admin_only');
    case 'not_found': return fail(res, 404, 'not_found', { what: WHATS.find((w) => w === r.what) ?? 'source' });
    case 'version_conflict': return fail(res, 409, 'version_conflict', n('version'));
    case 'waiting_changed': return fail(res, 409, 'waiting_changed', { waiting_version_id: str(r.waiting_version_id) });
    case 'invalid_state': {
      const reason = code(r.reason);
      return fail(res, 409, 'invalid_state', reason === null ? {} : { reason });
    }
    case 'locked': return fail(res, 409, 'locked', { lock_reason: code(r.lock_reason) });
    case 'duplicate': {
      const id = str(r.id);
      return fail(res, 409, 'duplicate', id === null ? {} : { id });
    }
    case 'already_live': case 'job_removed': case 'nothing_on': case 'busy':
      return fail(res, 409, r.status);
    case 'over_limit':
      if (r.reason !== 'live_chars') return fail(res, 409, 'over_limit', { reason: 'too_many_sources', ...n('max_open') });
      return fail(res, 409, 'over_limit', {
        reason: 'live_chars',
        ...(r.bot === 'christy' || r.bot === 'lexy' ? { bot: r.bot } : {}),
        job_mapping_id: str(r.job_mapping_id), job_title: str(r.job_title), ...n('chars'), ...n('this_source_chars'), ...n('max_chars'),
      });
    case 'not_deployed': return fail(res, 503, 'not_deployed');
    // db_error, bad_answer and anything unknown.
    default: return fail(res, 503, 'sources_unavailable');
  }
}

export function createWhatsappSourcesRouter(deps: WhatsappSourcesRouterDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? (() => createSupabaseSourceStore(supabase as unknown as SupabaseClient));
  const config = deps.config ?? (() => loadWhatsappConfig(process.env));
  const queue = deps.queue ?? (() => sharedSourceQueue(sourceReader));
  const intake = deps.intake ?? sourceIntake;
  const nowIso = (): string => (deps.clock?.() ?? new Date()).toISOString();
  const actorOf = (req: Request): string => String(req.authUser?.id ?? '');
  const pressOf = (req: Request, expectedVersion: number) => ({ expectedVersion, actorId: actorOf(req), now: nowIso() });

  // An unexpected throw is a closed 503, never a stack or an echo of the request.
  const safe = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, _next: NextFunction): void => {
    Promise.resolve().then(() => fn(req, res)).catch(() => {
      if (!res.headersSent) fail(res, 503, 'sources_unavailable');
    });
  };
  /** The parsed value; or null after a 400 that names the first field at fault. */
  const parse = <T>(res: Response, schema: z.ZodType<T>, value: unknown): T | null => {
    const r = schema.safeParse(value ?? {});
    if (r.success) return r.data;
    const field = r.error.issues[0]?.path[0];
    fail(res, 400, 'invalid_request', typeof field === 'string' && FIELDS.has(field) ? { field } : {});
    return null;
  };
  /** `work` with a place in the reading queue, given back when it was not used; 409 while the queue is full. */
  const withPlace = async (res: Response, work: (place: SourceQueuePlace) => Promise<void>): Promise<void> => {
    const place = queue().reserve();
    if (place === null) return fail(res, 409, 'queue_full', { max_waiting: SOURCE_QUEUE_MAX_WAITING });
    try {
      await work(place);
    } finally {
      place.release();
    }
  };
  const accepted = (res: Response, source: SourceRow): void => { res.status(202).json({ source }); };

  router.use(requireRole('admin'));
  router.use((_req: Request, res: Response, next: NextFunction): void => {
    if (sourcesArmed(config())) next();
    else fail(res, 503, 'not_armed');
  });

  router.get('/', safe(async (req, res) => {
    const q = parse(res, listQuery, req.query);
    if (q === null) return;
    const r = await store().list(q.archived === '1' || q.archived === 'true', nowIso());
    if (!r.ok) return refuse(res, r);
    res.json({
      switches: r.switches, sources: r.sources, open: r.open, archived: r.archived, pools: r.pools,
      limits: {
        ...r.limits, label_max: LABEL_MAX, url_max: URL_MAX, file_max_bytes: SOURCE_FILE_MAX_BYTES,
        page_max_bytes: SOURCE_PAGE_MAX_BYTES, reads_per_hour: SOURCE_READS_PER_HOUR,
      },
    } satisfies SourceList);
  }));

  router.get('/:id', safe(async (req, res) => {
    const id = parse(res, ID, req.params.id);
    if (id === null) return;
    const r = await store().get(id, nowIso());
    if (!r.ok) return refuse(res, r);
    res.json({ switches: r.switches, source: r.source, events: r.events } satisfies SourceDetail);
  }));

  router.post('/link', safe(async (req, res) => {
    const b = parse(res, linkBody, req.body);
    if (b === null) return;
    const link = intake.link(b.url);
    if (!link.ok) return fail(res, 422, 'refused_address');
    await withPlace(res, async (place) => {
      const r = await store().add({
        kind: 'link', label: b.label ?? link.host.slice(0, LABEL_MAX), url: link.url, fileLabel: null, bot: b.bot, jobMappingId: b.job_mapping_id,
      }, actorOf(req), nowIso());
      if (!r.ok) return refuse(res, r);
      place.start({ id: r.source.id, attempt: r.attempt, file: null, fileLabel: null });
      accepted(res, r.source);
    });
  }));

  const refused = new WeakSet<object>();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: SOURCE_FILE_MAX_BYTES, files: 1, fields: 4, parts: 5, fieldSize: 2_048, fieldNameSize: 40, headerPairs: 20 },
    // A type the page does not offer is not even held in memory.
    fileFilter: (req, file, done) => {
      const offered = intake.fileKind(file.originalname) !== null;
      if (!offered) refused.add(req);
      done(null, offered);
    },
  }).single('file');
  /** The upload's error, or null. A person who leaves half way counts as an error, so the place is given back. */
  const receive = (req: Request, res: Response): Promise<unknown> => new Promise((done) => {
    res.once('close', () => done('left'));
    upload(req, res, (err?: unknown) => done(err ?? null));
  });

  router.post('/file', safe((req, res) => withPlace(res, async (place) => {
    const bad = await receive(req, res);
    if (bad !== null) {
      if ((bad as { code?: unknown }).code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'too_big', { max_bytes: SOURCE_FILE_MAX_BYTES });
      return fail(res, 400, 'invalid_request', { field: 'file' });
    }
    if (refused.has(req)) return fail(res, 422, 'wrong_type');
    const file = req.file;
    const kind = file === undefined ? null : intake.fileKind(file.originalname);
    if (file === undefined || kind === null) return fail(res, 400, 'invalid_request', { field: 'file' });
    if (file.buffer.length === 0) return fail(res, 422, 'empty_file');
    const fileLabel = intake.fileLabel(file.originalname);
    const body = { ...(req.body as Record<string, unknown> | undefined) };
    const read = (source: SourceRow, attempt: number): void => {
      place.start({ id: source.id, attempt, file: { buffer: file.buffer, originalname: file.originalname }, fileLabel });
      accepted(res, source);
    };

    if ('source_id' in body) {
      const b = parse(res, newCopyFields, body);
      if (b === null) return;
      const found = await store().get(b.source_id, nowIso());
      if (!found.ok) return refuse(res, found);
      if (found.source.kind === 'link') return fail(res, 409, 'invalid_state', { reason: 'not_a_file' });
      const again = await store().readAgain(b.source_id, actorOf(req), nowIso());
      if (!again.ok) return refuse(res, again);
      return read(again.source, again.attempt);
    }
    const b = parse(res, fileFields, body);
    if (b === null) return;
    const r = await store().add({
      kind, label: b.label ?? Array.from(fileLabel).slice(0, LABEL_MAX).join(''), url: null, fileLabel, bot: b.bot, jobMappingId: b.job_mapping_id,
    }, actorOf(req), nowIso());
    if (!r.ok) return refuse(res, r);
    read(r.source, r.attempt);
  })));

  router.post('/:id/read', safe(async (req, res) => {
    const id = parse(res, ID, req.params.id);
    if (id === null || parse(res, emptyBody, req.body) === null) return;
    await withPlace(res, async (place) => {
      // A file is not kept, so only a link can be read again; asked before the attempt number goes up.
      const found = await store().get(id, nowIso());
      if (!found.ok) return refuse(res, found);
      if (found.source.kind !== 'link') return fail(res, 409, 'invalid_state', { reason: 'not_a_link' });
      const r = await store().readAgain(id, actorOf(req), nowIso());
      if (!r.ok) return refuse(res, r);
      place.start({ id, attempt: r.attempt, file: null, fileLabel: null });
      accepted(res, r.source);
    });
  }));

  router.post('/:id/sections/:sid', safe(async (req, res) => {
    const id = parse(res, ID, req.params.id);
    if (id === null) return;
    const sid = parse(res, ID, req.params.sid);
    if (sid === null) return;
    const b = parse(res, sectionBody, req.body);
    if (b === null) return;
    const r = await store().sectionUse(id, sid, b.use, b.waiting_version_id, pressOf(req, b.expected_version));
    if (!r.ok) return refuse(res, r);
    res.json({ source: r.source });
  }));

  /** The presses that name a source and a version and answer with the source. */
  const press = <B extends { expected_version: number }>(path: string, schema: z.ZodType<B>, send: (s: SourceStore, id: string, b: B, req: Request) => ReturnType<SourceStore['archive']>): void => {
    router.post(path, safe(async (req, res) => {
      const id = parse(res, ID, req.params.id);
      if (id === null) return;
      const b = parse(res, schema, req.body);
      if (b === null) return;
      const r = await send(store(), id, b, req);
      if (!r.ok) return refuse(res, r);
      res.json({ source: r.source });
    }));
  };
  press('/:id/live', waitingBody, (s, id, b, req) => s.makeLive(id, b.waiting_version_id, pressOf(req, b.expected_version)));
  press('/:id/edit', versionBody, (s, id, b, req) => s.editLive(id, pressOf(req, b.expected_version)));
  press('/:id/dismiss', waitingBody, (s, id, b, req) => s.keepOld(id, b.waiting_version_id, pressOf(req, b.expected_version)));
  press('/:id/job', jobBody, (s, id, b, req) => s.setJob(id, b.job_mapping_id, pressOf(req, b.expected_version)));
  press('/:id/archive', versionBody, (s, id, b, req) => s.archive(id, pressOf(req, b.expected_version)));
  press('/:id/restore', versionBody, (s, id, b, req) => s.restore(id, pressOf(req, b.expected_version)));

  router.delete('/:id', safe(async (req, res) => {
    const id = parse(res, ID, req.params.id);
    if (id === null) return;
    const q = parse(res, deleteQuery, req.query);
    if (q === null) return;
    const r = await store().remove(id, pressOf(req, q.expected_version));
    if (!r.ok) return refuse(res, r);
    res.json({ id: r.id });
  }));

  router.put('/switch', safe(async (req, res) => {
    const b = parse(res, switchBody, req.body);
    if (b === null) return;
    const r = await store().settingsWrite(b.enabled, pressOf(req, b.expected_version));
    if (!r.ok) return refuse(res, r);
    res.json({ switches: r.switches });
  }));

  return router;
}

export const whatsappSourcesRouter = createWhatsappSourcesRouter();
