/**
 * M067 Sources: the staff API (routes/whatsapp-sources.ts) mounted as in app.ts: before the Bot knowledge router,
 * behind the shared-viewer gate and the read-only gate. The database is a recording fake (0259's own rules are
 * proven by app/supabase/tests/whatsapp_sources_assert.sql) and the reader is a fake. Everything is invented.
 */
import { readFileSync } from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSourceQueue, type SourceQueue, type SourceReader } from '../integrations/whatsapp/source-queue.js';
import type { SourceIntake } from '../integrations/whatsapp/source-reader.js';
import { createSupabaseSourceStore } from '../integrations/whatsapp/source-store.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import type { KnowledgeStore } from '../integrations/whatsapp/knowledge-store.js';
import { sharedViewerGate } from '../lib/shared-viewer-routes.js';
import { MemoryRateLimitStore, createRateLimitMiddleware, setRateLimitStore } from '../lib/rate-limit.js';
import { viewerReadOnly } from '../lib/rbac.js';
import { createWhatsappKnowledgeRouter } from '../routes/whatsapp-knowledge.js';
import { createWhatsappSourcesRouter } from '../routes/whatsapp-sources.js';
import { JOB, SECTION, SRC, T, WAITING, sectionJson, sourceJson, sourceSqlAnswers, switchesJson, versionJson } from './support/whatsapp-sources-fixtures.js';

const ADMIN = '0f000000-0000-4000-8000-0000000000a1';
const P = '/api/bot-knowledge/sources';
const ON = { WHATSAPP_SOURCES_ENABLED: 'true' };
type Who = 'admin' | 'interviewer' | 'viewer' | 'shared' | null;
type Answers = Record<string, unknown>;

const intake: SourceIntake = {
  link: (typed) => (typed.includes('10.0.0.1') ? { ok: false } : { ok: true, url: `https://${typed.replace(/^https:\/\//, '')}`, host: 'about.example' }),
  fileKind: (name) => (/\.pdf$/i.test(name) ? 'pdf' : /\.docx$/i.test(name) ? 'word' : /\.html?$/i.test(name) ? 'html' : null),
  fileLabel: (name) => `label of ${name}`,
};

function setup(options: { who?: Who; env?: Record<string, string>; answers?: Answers; reader?: SourceReader; queue?: SourceQueue } = {}) {
  const { who = 'admin', env = ON } = options;
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const store = createSupabaseSourceStore({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      const a = options.answers?.[fn] ?? sourceSqlAnswers[fn];
      return a instanceof Error ? { data: null, error: a } : { data: a, error: null };
    },
  } as unknown as SupabaseClient);
  const read = vi.fn(async () => ({ ok: true as const, kind: 'link' as const, sections: [], cut: false }));
  const queue = options.queue ?? createSourceQueue({ store, reader: options.reader ?? { readLink: read, readFile: read }, sleep: async () => undefined });
  const app = express();
  app.use(express.json());
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (who === null) { res.status(401).json({ error: { type: 'authentication_error' } }); return; }
    const role = who === 'shared' ? 'viewer' : who;
    (req as unknown as { authUser: unknown }).authUser = { id: ADMIN, appRole: role, active: true, shared: who === 'shared', email: null, aal: 'aal2', orgId: null };
    next();
  });
  app.use(sharedViewerGate);
  app.use(viewerReadOnly);
  const config = () => loadWhatsappConfig(env);
  const clock = () => new Date(T);
  app.use(P, createWhatsappSourcesRouter({ store: () => store, config, queue: () => queue, intake, clock }));
  // Bot knowledge behind it, with ta_access ON: an interviewer may open the page, and still not the sources.
  const settings = { enabled: true, pay_allowed: false, website: null, ta_access: true, version: 1, updated_at: null, updated_by_name: null };
  app.use('/api/bot-knowledge', createWhatsappKnowledgeRouter({
    store: () => ({
      settingsRead: async () => ({ status: 'ok', settings }),
      overview: async () => ({ status: 'ok', settings, counts: {}, jobs: [], pools: [], open_questions: 0 }),
    } as unknown as KnowledgeStore),
    config, clock, sources: () => store,
  }));
  return { app, calls, queue, read, fns: () => calls.map((c) => c.fn) };
}
const PRESS = { waiting_version_id: WAITING, expected_version: 3 };
type Method = 'get' | 'post' | 'put' | 'delete';
const ROUTES: Array<[Method, string, object | undefined, string, number]> = [
  ['get', P, undefined, 'whatsapp_source_list', 200],
  ['get', `${P}/${SRC}`, undefined, 'whatsapp_source_get', 200],
  ['post', `${P}/link`, { url: 'about.example', bot: 'both', job_mapping_id: null }, 'whatsapp_source_add', 202],
  ['post', `${P}/${SRC}/read`, {}, 'whatsapp_source_read_again', 202],
  ['post', `${P}/${SRC}/sections/${SECTION}`, { ...PRESS, use: false }, 'whatsapp_source_section_use', 200],
  ['post', `${P}/${SRC}/live`, PRESS, 'whatsapp_source_make_live', 200],
  ['post', `${P}/${SRC}/edit`, { expected_version: 3 }, 'whatsapp_source_edit_live', 200],
  ['post', `${P}/${SRC}/dismiss`, PRESS, 'whatsapp_source_keep_old', 200],
  ['post', `${P}/${SRC}/job`, { job_mapping_id: JOB, expected_version: 3 }, 'whatsapp_source_set_job', 200],
  ['post', `${P}/${SRC}/archive`, { expected_version: 3 }, 'whatsapp_source_archive', 200],
  ['post', `${P}/${SRC}/restore`, { expected_version: 3 }, 'whatsapp_source_restore', 200],
  ['delete', `${P}/${SRC}?expected_version=3`, undefined, 'whatsapp_source_delete', 200],
  ['put', `${P}/switch`, { enabled: true, expected_version: 1 }, 'whatsapp_source_settings_write', 200],
];
const send = (app: express.Express, method: Method, path: string, body?: object) => {
  const r = request(app)[method](path);
  return body === undefined ? r : r.send(body);
};
const upload = (app: express.Express, fields: Record<string, string>, name: string | null = 'handbook.pdf', content = Buffer.from('%PDF-1.7')) => {
  const r = request(app).post(`${P}/file`);
  for (const [k, v] of Object.entries(fields)) r.field(k, v);
  if (name !== null) r.attach('file', content, name);
  return r;
};
const NEW = { bot: 'both', job_mapping_id: 'all' };

describe('who may open Sources (S20)', () => {
  it.each(ROUTES)('%s %s: an admin only, also while ta_access is on; nobody else causes a database call', async (method, path, body, fn, ok) => {
    const admin = setup();
    expect((await send(admin.app, method, path, body)).status).toBe(ok);
    await admin.queue.idle();
    expect(admin.fns()).toContain(fn);
    for (const who of ['interviewer', 'viewer', 'shared'] as const) {
      const s = setup({ who });
      const r = await send(s.app, method, path, body);
      expect([who, r.status]).toEqual([who, 403]);
      expect(s.calls).toEqual([]);
      expect(JSON.stringify(r.body)).not.toContain('about.example');
    }
    expect((await send(setup({ who: null }).app, method, path, body)).status).toBe(401);
  });

  it('a file upload too', async () => {
    expect((await upload(setup().app, NEW)).status).toBe(202);
    for (const who of ['interviewer', 'viewer', 'shared'] as const) expect((await upload(setup({ who }).app, NEW)).status).toBe(403);
  });
});

describe('the server switch (S25)', () => {
  it.each(ROUTES)('%s %s: 503 not_armed while it is off, unset or Bot knowledge is off, with no database call', async (method, path, body) => {
    const off: Array<Record<string, string>> = [{}, { WHATSAPP_SOURCES_ENABLED: 'false' }, { WHATSAPP_SOURCES_ENABLED: '1' }, { ...ON, WHATSAPP_KNOWLEDGE_ENABLED: 'false' }];
    for (const env of off) {
      const s = setup({ env });
      const r = await send(s.app, method, path, body);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: 'not_armed' });
      expect(s.calls).toEqual([]);
    }
  });

  it.each(ROUTES)('%s %s: 503 not_deployed before the migration', async (method, path, body) => {
    const missing = Object.assign(new Error('x'), { code: 'PGRST202' });
    const s = setup({ answers: Object.fromEntries(Object.keys(sourceSqlAnswers).map((f) => [f, missing])) });
    const r = await send(s.app, method, path, body);
    expect([r.status, r.body]).toEqual([503, { error: 'not_deployed' }]);
  });
});

describe('the overview count', () => {
  const overview = (options: Parameters<typeof setup>[0]) => {
    const s = setup(options);
    return request(s.app).get('/api/bot-knowledge/overview').then((r) => ({ body: r.body as Record<string, unknown>, status: r.status, fns: s.fns() }));
  };
  it('an admin gets it while the switch is on', async () => {
    const r = await overview({});
    expect(r.body.sources).toEqual({ armed: true, deployed: true, enabled: false, in_use: false, waiting: 3, needs_review: 1, page_changed: 1, cannot_check: 1 });
  });
  it('S20, S28: with the switch off, or for an interviewer, there is no such key and no extra call', async () => {
    for (const o of [{ env: {} }, { who: 'interviewer' as const }]) {
      const r = await overview(o);
      expect(r.status).toBe(200);
      expect(r.body).not.toHaveProperty('sources');
      expect(r.fns).toEqual([]);
    }
  });
  it('a count that cannot be read never costs the page its overview', async () => {
    const down = await overview({ answers: { whatsapp_source_overview: Object.assign(new Error('x'), { code: '57014' }) } });
    expect([down.status, down.body.sources]).toEqual([200, { armed: true, deployed: true, enabled: false, in_use: false, waiting: null, needs_review: null, page_changed: null, cannot_check: null }]);
    const missing = await overview({ answers: { whatsapp_source_overview: Object.assign(new Error('x'), { code: '42883' }) } });
    expect(missing.body.sources).toMatchObject({ deployed: false, waiting: null });
  });
});

describe('reading and lists', () => {
  it('the list carries the limits of the form', async () => {
    const r = await request(setup().app).get(`${P}?archived=1`);
    expect(r.body).toMatchObject({ switches: switchesJson, sources: [sourceJson()], open: 1, archived: 0 });
    expect(r.body.limits).toEqual({
      max_open: 30, max_sections: 60, max_live_chars: 24_000, label_max: 120, url_max: 2_000, file_max_bytes: 10_485_760, page_max_bytes: 5_242_880, reads_per_hour: 10,
    });
  });
  it('S19: a source comes with its sections and its last events', async () => {
    const r = await request(setup().app).get(`${P}/${SRC}`);
    expect(r.body.source.waiting).toEqual({ ...versionJson(), sections: [sectionJson()] });
    expect(r.body.events).toHaveLength(1);
  });
});

describe('add a link', () => {
  const add = (app: express.Express, over: object = {}) => request(app).post(`${P}/link`).send({ url: 'about.example/team', bot: 'christy', job_mapping_id: JOB, ...over });

  it('answers 202 at once, before the page is read', async () => {
    const s = setup({ reader: { readLink: () => new Promise(() => undefined), readFile: () => new Promise(() => undefined) } });
    const r = await add(s.app, { label: '  About\u200b   us ' });
    expect(r.status).toBe(202);
    expect(r.body.source.status).toBe('waiting');
    expect(s.calls[0]).toEqual({ fn: 'whatsapp_source_add', args: {
      p_kind: 'link', p_label: 'About us', p_url: 'https://about.example/team', p_file_label: null, p_bot: 'christy', p_job_mapping_id: JOB, p_actor: ADMIN, p_actor_role: 'admin', p_now: T,
    } });
  });
  it('without a name the site is the name', async () => {
    const s = setup();
    await add(s.app, { label: '  ' });
    expect(s.calls[0]!.args.p_label).toBe('about.example');
  });
  it('a refused address saves nothing and is not repeated', async () => {
    const s = setup();
    const r = await add(s.app, { url: 'http://10.0.0.1/admin' });
    expect([r.status, r.body]).toEqual([422, { error: 'refused_address' }]);
    expect(s.calls).toEqual([]);
  });
  it.each([
    [{ job_mapping_id: undefined }, 'job_mapping_id'], [{ bot: 'alex' }, 'bot'], [{ url: '' }, 'url'], [{ url: 'a'.repeat(4_001) }, 'url'], [{ label: 'x'.repeat(121) }, 'label'], [{ extra: 1 }, undefined],
  ])('a form fault is 400 with the field: %j', async (over, field) => {
    const s = setup();
    const r = await add(s.app, over);
    expect([r.status, r.body]).toEqual([400, field === undefined ? { error: 'invalid_request' } : { error: 'invalid_request', field }]);
    expect(s.calls).toEqual([]);
  });
  it('a refusal of the database gives the place back', async () => {
    const s = setup({ answers: { whatsapp_source_add: { status: 'duplicate', id: SRC } } });
    for (let n = 0; n < 6; n += 1) expect((await add(s.app)).body).toEqual({ error: 'duplicate', id: SRC });
    expect(s.queue.reserve()).not.toBeNull();
  });
  it('one runs and three wait; the next is told so and nothing is saved', async () => {
    const never = () => new Promise<never>(() => undefined);
    const s = setup({ reader: { readLink: never, readFile: never } });
    for (let n = 0; n < 4; n += 1) expect((await add(s.app)).status).toBe(202);
    const before = s.calls.length;
    const r = await add(s.app);
    expect([r.status, r.body]).toEqual([409, { error: 'queue_full', max_waiting: 3 }]);
    const file = await upload(s.app, NEW);
    expect([file.status, file.body.error]).toEqual([409, 'queue_full']);
    expect(s.calls).toHaveLength(before);
  });
});

describe('add a file', () => {
  it('a new source: name, kind, all jobs in words; the file goes to the reader', async () => {
    const s = setup();
    const r = await upload(s.app, { ...NEW, label: 'Handbook' });
    expect(r.status).toBe(202);
    await s.queue.idle();
    expect(s.calls[0]!.args).toMatchObject({ p_kind: 'pdf', p_label: 'Handbook', p_url: null, p_file_label: 'label of handbook.pdf', p_bot: 'both', p_job_mapping_id: null });
    expect(s.read).toHaveBeenCalledWith({ buffer: Buffer.from('%PDF-1.7'), originalname: 'handbook.pdf' }, { allJobs: true });
    expect(s.calls.find((c) => c.fn === 'whatsapp_source_read_done')!.args).toMatchObject({ p_attempt: 1, p_file_label: 'label of handbook.pdf' });
  });
  it('a new copy of a file source uses the next attempt and keeps bot and job', async () => {
    const s = setup({ answers: { whatsapp_source_get: { ...sourceSqlAnswers.whatsapp_source_get, source: sourceJson({ kind: 'word', url: null, file_label: 'old.docx', waiting: null }) } } });
    expect((await upload(s.app, { source_id: SRC })).status).toBe(202);
    await s.queue.idle();
    expect(s.fns()).toEqual(['whatsapp_source_get', 'whatsapp_source_read_again', 'whatsapp_source_read_start', 'whatsapp_source_read_done']);
    expect(s.calls[3]!.args.p_attempt).toBe(2);
  });
  it('a link cannot become a file, and a file cannot be read again without the file', async () => {
    const link = setup();
    const a = await upload(link.app, { source_id: SRC });
    expect([a.status, a.body]).toEqual([409, { error: 'invalid_state', reason: 'not_a_file' }]);
    expect(link.fns()).toEqual(['whatsapp_source_get']);
    const file = setup({ answers: { whatsapp_source_get: { ...sourceSqlAnswers.whatsapp_source_get, source: sourceJson({ kind: 'pdf', url: null, file_label: 'a.pdf', waiting: null }) } } });
    const b = await request(file.app).post(`${P}/${SRC}/read`).send({});
    expect([b.status, b.body]).toEqual([409, { error: 'invalid_state', reason: 'not_a_link' }]);
    expect(file.fns()).toEqual(['whatsapp_source_get']);
  });
  it.each([
    ['another type', NEW, 'run.exe', '%PDF', 422, { error: 'wrong_type' }],
    ['no file', NEW, null, '', 400, { error: 'invalid_request', field: 'file' }],
    ['an empty file', NEW, 'a.pdf', '', 422, { error: 'empty_file' }],
    ['no job said', { bot: 'both' }, 'a.pdf', '%PDF', 400, { error: 'invalid_request', field: 'job_mapping_id' }],
    ['a new copy with a bot', { source_id: SRC, bot: 'both' }, 'a.pdf', '%PDF', 400, { error: 'invalid_request' }],
    ['an unknown part', { ...NEW, color: 'red' }, 'a.pdf', '%PDF', 400, { error: 'invalid_request' }],
    ['a huge text part', { ...NEW, label: 'x'.repeat(5_000) }, 'a.pdf', '%PDF', 400, { error: 'invalid_request', field: 'file' }],
  ])('refused before anything is saved: %s', async (_what, fields, name, content, status, body) => {
    const s = setup();
    const r = await upload(s.app, fields as Record<string, string>, name, Buffer.from(content));
    expect([r.status, r.body]).toEqual([status, body]);
    expect(s.calls).toEqual([]);
    for (let n = 0; n < 4; n += 1) expect(s.queue.reserve()).not.toBeNull();
  });
  it('over 10 MB is 413, two files and a body that is not a form are 400', async () => {
    const s = setup();
    const big = await upload(s.app, NEW, 'a.pdf', Buffer.alloc(10_485_761));
    expect([big.status, big.body]).toEqual([413, { error: 'too_big', max_bytes: 10_485_760 }]);
    expect((await upload(s.app, NEW).attach('file', Buffer.from('%PDF'), 'b.pdf')).status).toBe(400);
    expect((await request(s.app).post(`${P}/file`).send({ bot: 'both' })).status).toBe(400);
    expect(s.calls).toEqual([]);
  });
  it('a person who leaves half way through an upload does not keep a place', async () => {
    const s = setup();
    const server = s.app.listen(0);
    try {
      const { port } = server.address() as { port: number };
      const net = await import('node:net');
      for (let n = 0; n < 5; n += 1) {
        const c = net.connect(port, '127.0.0.1');
        c.on('error', () => undefined);
        c.write(`POST ${P}/file HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 90000\r\n\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF`);
        await new Promise((r) => { setTimeout(r, 40); });
        c.destroy();
        await new Promise((r) => { setTimeout(r, 40); });
      }
      expect(s.calls).toEqual([]);
      for (let n = 0; n < 4; n += 1) expect(s.queue.reserve()).not.toBeNull();
    } finally {
      server.close();
    }
  });
});

describe('the presses', () => {
  it('S17: Make live sends the waiting version and the version of the screen, unchanged', async () => {
    const s = setup();
    await request(s.app).post(`${P}/${SRC}/live`).send(PRESS);
    expect(s.calls).toEqual([{ fn: 'whatsapp_source_make_live', args: { p_id: SRC, p_waiting_version_id: WAITING, p_expected_version: 3, p_actor: ADMIN, p_actor_role: 'admin', p_now: T } }]);
  });

  const over = { status: 'over_limit', reason: 'live_chars', bot: 'lexy', job_mapping_id: JOB, job_title: 'Inside Sales', chars: 25_000, this_source_chars: 9_000, max_chars: 24_000 };
  it.each([
    [{ status: 'waiting_changed', waiting_version_id: null }, 409, { error: 'waiting_changed', waiting_version_id: null }],
    [{ status: 'version_conflict', version: 9 }, 409, { error: 'version_conflict', version: 9 }],
    [{ status: 'already_live' }, 409, { error: 'already_live' }],
    [{ status: 'job_removed' }, 409, { error: 'job_removed' }],
    [{ status: 'nothing_on' }, 409, { error: 'nothing_on' }],
    [{ status: 'busy' }, 409, { error: 'busy' }],
    [{ status: 'locked', lock_reason: 'contact' }, 409, { error: 'locked', lock_reason: 'contact' }],
    [{ status: 'invalid_state', reason: 'archived' }, 409, { error: 'invalid_state', reason: 'archived' }],
    [over, 409, { error: 'over_limit', ...over, status: undefined }],
    [{ status: 'over_limit', reason: 'too_many_sources', max_open: 30 }, 409, { error: 'over_limit', reason: 'too_many_sources', max_open: 30 }],
    [{ status: 'not_found', what: 'job' }, 404, { error: 'not_found', what: 'job' }],
    [{ status: 'forbidden', needs: 'admin' }, 403, { error: 'admin_only' }],
    [{ status: 'invalid_request', field: 'label' }, 400, { error: 'invalid_request', field: 'label' }],
    [{ status: 'something_new', text: 'https://private.example' }, 503, { error: 'sources_unavailable' }],
    [{ status: 'invalid_state', reason: 'https://private.example' }, 409, { error: 'invalid_state' }],
  ])('a refusal of the database has one clear answer: %j', async (answer, status, body) => {
    const r = await request(setup({ answers: { whatsapp_source_make_live: answer } }).app).post(`${P}/${SRC}/live`).send(PRESS);
    expect([r.status, r.body]).toEqual([status, JSON.parse(JSON.stringify(body))]);
  });

  it('bad ids, missing versions and extra keys never reach the database', async () => {
    const s = setup();
    const bad: Array<[Method, string, object | undefined]> = [
      ['get', `${P}/nope`, undefined], ['post', `${P}/${SRC}/live`, { expected_version: 3 }], ['post', `${P}/${SRC}/archive`, { expected_version: '3' }],
      ['post', `${P}/${SRC}/archive`, { expected_version: 3, p_actor_role: 'admin' }], ['post', `${P}/${SRC}/job`, { job_mapping_id: null, expected_version: 3 }],
      ['post', `${P}/${SRC}/sections/x`, { ...PRESS, use: true }], ['delete', `${P}/${SRC}`, undefined], ['put', `${P}/switch`, { enabled: 'yes', expected_version: 1 }], ['get', `${P}?archived=maybe`, undefined],
    ];
    for (const [m, path, body] of bad) expect([path, (await send(s.app, m, path, body)).status]).toEqual([path, 400]);
    expect(s.calls).toEqual([]);
  });
});

describe('S37: only an accepted reading counts towards the hourly limit', () => {
  const limited = (answers: number[]) => {
    setRateLimitStore(new MemoryRateLimitStore());
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => { (req as unknown as { authUser: unknown }).authUser = { id: ADMIN }; next(); });
    app.post('/read', createRateLimitMiddleware({ config: { limit: 3, windowSec: 3_600, maxKeys: 100 }, prefix: 't:', useUserKey: true, countsOnly: 202 }), (_req, res) => { res.status(answers.shift() ?? 202).json({}); });
    return async (n: number) => { const seen: number[] = []; for (let i = 0; i < n; i += 1) seen.push((await request(app).post('/read')).status); return seen; };
  };
  it('refused, full and failed requests are given back; accepted ones are not', async () => {
    const send = limited([422, 409, 503, 422, 409, 400, 202, 422, 202, 202]);
    expect(await send(12)).toEqual([422, 409, 503, 422, 409, 400, 202, 422, 202, 202, 429, 429]);
  });
  it('a 429 of the limit itself gives nothing back', async () => {
    const send = limited([]);
    expect(await send(6)).toEqual([202, 202, 202, 429, 429, 429]);
  });
  it('S55: a caller who leaves before the answer stays counted, because the reading may still be accepted', async () => {
    setRateLimitStore(new MemoryRateLimitStore());
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => { (req as unknown as { authUser: unknown }).authUser = { id: ADMIN }; next(); });
    let left = 0;
    app.post('/read', createRateLimitMiddleware({ config: { limit: 3, windowSec: 3_600, maxKeys: 100 }, prefix: 't:', useUserKey: true, countsOnly: 202 }), (req, res) => {
      if (req.query.wait === undefined) { res.status(202).json({}); return; }
      res.once('close', () => { left += 1; });
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((done) => { server.once('listening', done); });
      const { port } = server.address() as { port: number };
      for (let i = 1; i <= 3; i += 1) {
        const stop = new AbortController();
        const sent = fetch(`http://127.0.0.1:${port}/read?wait=1`, { method: 'POST', signal: stop.signal }).catch(() => null);
        setTimeout(() => { stop.abort(); }, 60);
        await sent;
        await vi.waitFor(() => { expect(left).toBe(i); });
      }
      expect((await fetch(`http://127.0.0.1:${port}/read`, { method: 'POST' })).status).toBe(429);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => { server.close(done); });
    }
  });
  it('app.ts uses it for the three routes that read', () => {
    const app = readFileSync(new URL('../app.ts', import.meta.url), 'utf8');
    expect(app).toMatch(/limit: SOURCE_READS_PER_HOUR[^\n]{0,160}countsOnly: 202/);
    expect(app.match(/app\.post\('\/api\/bot-knowledge\/sources\/[^']+', sourceReads\);/g)).toHaveLength(3);
  });
});
