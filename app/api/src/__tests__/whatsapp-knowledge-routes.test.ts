/**
 * M057 Bot knowledge: the staff API (routes/whatsapp-knowledge.ts) behind the real gates of app.ts in their
 * order (a fake sign-in, sharedViewerGate, viewerReadOnly, then the router's own gate).
 * - Admin only until an admin turns on `ta_access` (owner 2026-12-23 "make it hidden"); viewers and the shared
 *   viewer get 403 on every route, GET included; signed out is 401.
 * - The env arm "false": overview armed false, everything else 503 not_armed; unset means on.
 * - The text check runs before every write and again before Make live; SQL statuses map to fixed bodies that
 *   never echo the request.
 * The SQL is a recording fake; 0238's rules are proven by app/supabase/tests/whatsapp_knowledge_assert.sql.
 * Every person, job and text is invented.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createWhatsappKnowledgeRouter } from '../routes/whatsapp-knowledge.js';
import { sharedViewerGate } from '../lib/shared-viewer-routes.js';
import { viewerReadOnly } from '../lib/rbac.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { createSupabaseKnowledgeStore, type KnowledgeStore } from '../integrations/whatsapp/knowledge-store.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Json } from '../integrations/whatsapp/store.js';

const ADMIN = '0f000000-0000-4000-8000-0000000000a1';
const TA = '0f000000-0000-4000-8000-0000000000b1';
const VIEWER = '0f000000-0000-4000-8000-0000000000c1';
const ITEM = '0f000000-0000-4000-8000-000000000101';
const JOB = '0f000000-0000-4000-8000-000000000201';
const REV = '0f000000-0000-4000-8000-000000000301';
const QUESTION = '0f000000-0000-4000-8000-000000000401';

type Who = { role: 'admin' | 'interviewer' | 'viewer'; id: string; shared?: boolean } | null;
const AS = {
  admin: { role: 'admin', id: ADMIN } as Who,
  ta: { role: 'interviewer', id: TA } as Who,
  viewer: { role: 'viewer', id: VIEWER } as Who,
  shared: { role: 'viewer', id: VIEWER, shared: true } as Who,
};

const itemJson = (over: Record<string, unknown> = {}) => ({
  id: ITEM, bot: 'christy', job_mapping_id: JOB, job_title: 'Inside Sales Associate', heading: 'location', kind: 'note', question: null,
  body: 'The office is in HSR Layout, Bengaluru.', status: 'draft', version: 2, live: null, has_changes: false, needs_admin: false,
  source_question_id: null, created_at: '2026-12-23T04:00:00.000Z', updated_at: '2026-12-23T04:00:00.000Z', updated_by_name: 'Asha', ...over,
});
const SETTINGS = { enabled: true, pay_allowed: false, website: null, ta_access: false, version: 1, updated_at: null, updated_by_name: null };

type Answers = Partial<Record<keyof KnowledgeStore, (...a: unknown[]) => unknown>>;
function fakeStore(over: Answers = {}) {
  const calls: [string, unknown[]][] = [];
  const answers: Required<Answers> = {
    overview: () => ({ status: 'ok', settings: SETTINGS, counts: { draft: 1, live: 0, live_with_changes: 0, archived: 0 }, jobs: [{ id: JOB, name: 'Inside Sales Associate', status: 'active' }], pools: [], open_questions: 2 }),
    list: () => ({ status: 'ok', items: [itemJson()], total: 1 }),
    item: () => ({ status: 'ok', item: itemJson() }),
    save: () => ({ status: 'ok', item: itemJson() }),
    makeLive: () => ({ status: 'ok', item: itemJson({ status: 'live' }) }),
    archive: () => ({ status: 'ok', item: itemJson({ status: 'archived' }) }),
    restore: () => ({ status: 'ok', item: itemJson() }),
    history: () => ({ status: 'ok', items: [], next_cursor: null }),
    settingsRead: () => ({ status: 'ok', settings: SETTINGS }),
    settingsWrite: () => ({ status: 'ok', settings: { ...SETTINGS, version: 2 } }),
    questions: () => ({ status: 'ok', since: '2026-11-23T05:00:00.000Z', total: 0, groups: [] }),
    questionWords: () => ({ status: 'ok', id: QUESTION, bot: 'lexy', topic: 'salary', heading: 'pay', job_title: null, created_at: '2026-12-22T05:00:00.000Z', text: 'what is the [name] pay' }),
    questionDismiss: () => ({ status: 'ok' }),
    tryItems: () => ({ status: 'ok', enabled: true, pay_allowed: false, website: null, job: { title: 'Inside Sales Associate', description: '' }, items: [] }),
    forThread: () => ({ status: 'ok' }),
    forInvite: () => ({ status: 'ok' }),
    ...over,
  } as Required<Answers>;
  const store = {} as Record<string, unknown>;
  for (const [k, fn] of Object.entries(answers)) {
    store[k] = async (...a: unknown[]) => { calls.push([k, a]); return fn(...a) as Json; };
  }
  return { store: store as unknown as KnowledgeStore, calls, names: () => calls.map((c) => c[0]) };
}

function appAs(who: Who, s: KnowledgeStore, env: NodeJS.ProcessEnv = {}, runner = { runDeepseek: async () => JSON.stringify({ action: 'reply', reply: 'It is in Bengaluru.' }) }) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (who === null) {
      res.status(401).json({ error: { type: 'authentication_error', message: 'Authentication required' } });
      return;
    }
    (req as unknown as { authUser: unknown }).authUser = { id: who.id, appRole: who.role, active: true, shared: who.shared === true, email: null, aal: 'aal2', orgId: null };
    next();
  });
  app.use(sharedViewerGate);
  app.use(viewerReadOnly);
  app.use('/api/bot-knowledge', createWhatsappKnowledgeRouter({
    store: () => s,
    config: () => loadWhatsappConfig(env),
    clock: () => new Date('2026-12-23T05:00:00.000Z'),
    tryRunner: () => runner,
  }));
  return app;
}

const P = '/api/bot-knowledge';
const ROUTES: Array<[string, string, unknown?]> = [
  ['get', `${P}/overview`],
  ['get', `${P}/items`],
  ['post', `${P}/items`, { bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'The office is in HSR Layout.' }],
  ['put', `${P}/items/${ITEM}`, { bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'The office is in HSR Layout.', expected_version: 2 }],
  ['post', `${P}/items/${ITEM}/live`, { expected_version: 2 }],
  ['post', `${P}/items/${ITEM}/archive`, { expected_version: 2 }],
  ['post', `${P}/items/${ITEM}/restore`, { revision_id: REV, expected_version: 2 }],
  ['get', `${P}/items/${ITEM}/history`],
  ['get', `${P}/history`],
  ['post', `${P}/check`, { heading: 'location', bot: 'christy', question: null, body: 'The office is in HSR Layout.' }],
  ['get', `${P}/questions`],
  ['get', `${P}/questions/${QUESTION}/words`],
  ['post', `${P}/questions/${QUESTION}/dismiss`, {}],
  ['put', `${P}/settings`, { enabled: true, pay_allowed: false, website: null, ta_access: true, expected_version: 1 }],
  ['post', `${P}/try`, { bot: 'christy', job_mapping_id: JOB, use: 'draft', christy_situation: 'warm_before_call', chat: [{ from: 'candidate', text: 'Where is the office?' }] }],
];

async function call(app: express.Express, method: string, path: string, body?: unknown) {
  const r = (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path);
  return body === undefined ? r : r.send(body as object);
}

describe('M057 routes: access', () => {
  it('viewer and shared viewer get 403 on every route, GET included', async () => {
    for (const who of [AS.viewer, AS.shared]) {
      const s = fakeStore();
      for (const [method, path, body] of ROUTES) {
        const r = await call(appAs(who, s.store), method, path, body);
        expect([method, path, r.status]).toEqual([method, path, 403]);
      }
      expect(s.calls).toEqual([]);
    }
  });

  it('interviewer gets 403 on every route while ta_access is off or unreadable', async () => {
    const cases: Answers[] = [
      { settingsRead: () => ({ status: 'ok', settings: { ...SETTINGS, ta_access: false } }) },
      { settingsRead: () => ({ status: 'ok' }) },
      { settingsRead: () => ({ status: 'db_error' }) },
      { settingsRead: () => ({ status: 'not_deployed' }) },
      { settingsRead: () => { throw new Error('down'); } },
    ];
    for (const over of cases) {
      const s = fakeStore(over);
      for (const [method, path, body] of ROUTES) {
        const r = await call(appAs(AS.ta, s.store), method, path, body);
        expect([path, r.status, r.body]).toEqual([path, 403, { error: { type: 'authorization_error', message: 'Insufficient permissions' } }]);
      }
      expect(new Set(s.names())).toEqual(new Set(['settingsRead']));
    }
  });

  it('interviewer with ta_access on: one-job make live ok, pay and all-jobs 403 forbidden_scope, settings 403 admin_only', async () => {
    const open = { settingsRead: () => ({ status: 'ok', settings: { ...SETTINGS, ta_access: true } }) };
    const s = fakeStore(open);
    const ok = await request(appAs(AS.ta, s.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect(ok.status).toBe(200);
    expect(ok.body.item.status).toBe('live');
    expect(s.calls.find((c) => c[0] === 'makeLive')?.[1].slice(0, 4)).toEqual([ITEM, 2, TA, 'interviewer']);
    // SQL decides pay and all-jobs items (needs_admin); the API maps its answer.
    const scoped = fakeStore({ ...open, makeLive: () => ({ status: 'forbidden_scope', needs: 'admin' }) });
    const r = await request(appAs(AS.ta, scoped.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect([r.status, r.body]).toEqual([403, { error: 'forbidden_scope', needs: 'admin' }]);
    const arch = fakeStore({ ...open, archive: () => ({ status: 'forbidden_scope' }) });
    expect((await request(appAs(AS.ta, arch.store)).post(`${P}/items/${ITEM}/archive`).send({ expected_version: 2 })).body).toEqual({ error: 'forbidden_scope', needs: 'admin' });
    const set = fakeStore(open);
    const st = await request(appAs(AS.ta, set.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: true, website: null, ta_access: true, expected_version: 1 });
    expect([st.status, st.body]).toEqual([403, { error: 'admin_only' }]);
    expect(set.names()).toEqual(['settingsRead']);
    // Every read route opens for the interviewer.
    for (const path of [`${P}/overview`, `${P}/items`, `${P}/history`, `${P}/questions`]) {
      expect((await request(appAs(AS.ta, fakeStore(open).store)).get(path)).status).toBe(200);
    }
    // The overview says which role the caller has.
    expect((await request(appAs(AS.ta, fakeStore(open).store)).get(`${P}/overview`)).body.role).toBe('interviewer');
  });

  it('signed out gets 401', async () => {
    const s = fakeStore();
    for (const [method, path, body] of ROUTES) expect((await call(appAs(null, s.store), method, path, body)).status).toBe(401);
    expect(s.calls).toEqual([]);
  });

  it('env arm off ("false"): overview answers armed false; every other route 503 not_armed; unset means on', async () => {
    const s = fakeStore();
    const off = appAs(AS.admin, s.store, { WHATSAPP_KNOWLEDGE_ENABLED: 'false' });
    for (const [method, path, body] of ROUTES) {
      const r = await call(off, method, path, body);
      if (path.endsWith('/overview')) expect([r.status, r.body]).toEqual([200, { armed: false }]);
      else expect([path, r.status, r.body]).toEqual([path, 503, { error: 'not_armed' }]);
    }
    expect(s.calls).toEqual([]);
    const on = await request(appAs(AS.admin, fakeStore().store, {})).get(`${P}/overview`);
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ armed: true, deployed: true, role: 'admin', settings: SETTINGS, open_questions: 2, limits: { max_items: 40, max_chars: 8000, body_max: 1200, pay_body_max: 400, question_max: 300 } });
    expect((await request(appAs(AS.admin, fakeStore().store, { WHATSAPP_KNOWLEDGE_ENABLED: 'true' })).get(`${P}/overview`)).body.armed).toBe(true);
  });
});

describe('M057 routes: checks and status mapping', () => {
  it('create runs the text check before the RPC and maps blocked_text to 422', async () => {
    const s = fakeStore();
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'both', job_mapping_id: null, heading: 'company', question: null, body: 'Top performers earn 6L in year one.' });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('blocked_text');
    expect(r.body.reasons.map((x: { reason: string }) => x.reason)).toContain('money_shorthand');
    expect(s.names()).toEqual([]);
    const ok = await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: JOB, heading: 'location', question: '', body: '  The office is in HSR Layout.  ', source_question_id: QUESTION });
    expect(ok.status).toBe(201);
    expect(s.calls[0]).toEqual(['save', [{ id: null, bot: 'christy', jobMappingId: JOB, heading: 'location', question: null, body: 'The office is in HSR Layout.', sourceQuestionId: QUESTION, expectedVersion: null }, ADMIN, '2026-12-23T05:00:00.000Z']]);
    // SQL's own backstop answer maps the same way.
    const sql = fakeStore({ save: () => ({ status: 'blocked_text', reasons: ['contact'] }) });
    const b = await request(appAs(AS.admin, sql.store)).put(`${P}/items/${ITEM}`).send({ bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'Near the metro.', expected_version: 2 });
    expect([b.status, b.body.reasons[0].reason]).toEqual([422, 'contact']);
    // Pay bodies are at most 400 characters.
    expect((await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'both', job_mapping_id: null, heading: 'pay', question: null, body: 'x'.repeat(401) })).status).toBe(400);
  });

  it('make live re-checks the working copy and passes the actor\'s role', async () => {
    const dirty = fakeStore({ item: () => ({ status: 'ok', item: itemJson({ heading: 'company', body: 'OTE is 7.5 for top performers.' }) }) });
    const r = await request(appAs(AS.admin, dirty.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('blocked_text');
    expect(dirty.names()).toEqual(['item']);
    const clean = fakeStore({ makeLive: () => ({ status: 'ok', item: itemJson({ status: 'live' }), unchanged: true }) });
    const ok = await request(appAs(AS.admin, clean.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect([ok.status, ok.body.unchanged]).toEqual([200, true]);
    expect(clean.calls.find((c) => c[0] === 'makeLive')?.[1].slice(0, 4)).toEqual([ITEM, 2, ADMIN, 'admin']);
    const missing = fakeStore({ item: () => ({ status: 'not_found', what: 'item' }) });
    expect((await request(appAs(AS.admin, missing.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 })).body).toEqual({ error: 'not_found', what: 'item' });
  });

  it('forbidden_scope maps to 403 with needs admin', async () => {
    const s = fakeStore({ makeLive: () => ({ status: 'forbidden_scope', needs: 'admin' }) });
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect([r.status, r.body]).toEqual([403, { error: 'forbidden_scope', needs: 'admin' }]);
    const f = fakeStore({ archive: () => ({ status: 'forbidden' }) });
    expect((await request(appAs(AS.admin, f.store)).post(`${P}/items/${ITEM}/archive`).send({ expected_version: 2 })).body).toEqual({ error: 'admin_only' });
  });

  it('version_conflict maps to 409 with the version', async () => {
    const s = fakeStore({ save: () => ({ status: 'version_conflict', version: 7 }), restore: () => ({ status: 'invalid_state' }) });
    const r = await request(appAs(AS.admin, s.store)).put(`${P}/items/${ITEM}`).send({ bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'Near the metro.', expected_version: 2 });
    expect([r.status, r.body]).toEqual([409, { error: 'version_conflict', version: 7 }]);
    const st = await request(appAs(AS.admin, s.store)).post(`${P}/items/${ITEM}/restore`).send({ revision_id: REV, expected_version: 2 });
    expect([st.status, st.body]).toEqual([409, { error: 'invalid_state' }]);
  });

  it('over_limit maps to 422 with the pool counts', async () => {
    const s = fakeStore({ makeLive: () => ({ status: 'over_limit', reason: 'pool', bot: 'lexy', job_mapping_id: JOB, items: 41, chars: 7900, max_items: 40, max_chars: 8000 }) });
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect([r.status, r.body]).toEqual([422, { error: 'over_limit', reason: 'pool', bot: 'lexy', job_mapping_id: JOB, items: 41, chars: 7900, max_items: 40, max_chars: 8000 }]);
    const t = fakeStore({ save: () => ({ status: 'over_limit', reason: 'too_many_items', max_items: 500 }) });
    const c = await request(appAs(AS.admin, t.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: null, heading: 'location', question: null, body: 'Near the metro.' });
    expect([c.status, c.body]).toEqual([422, { error: 'over_limit', reason: 'too_many_items', max_items: 500 }]);
  });

  it('settings: an interviewer gets 403 admin_only before any RPC', async () => {
    const s = fakeStore({ settingsRead: () => ({ status: 'ok', settings: { ...SETTINGS, ta_access: true } }) });
    const r = await request(appAs(AS.ta, s.store)).put(`${P}/settings`).send({ enabled: false, pay_allowed: false, website: null, ta_access: false, expected_version: 1 });
    expect([r.status, r.body]).toEqual([403, { error: 'admin_only' }]);
    expect(s.names()).toEqual(['settingsRead']);
  });

  it('settings: a bad website is 400 with field website', async () => {
    for (const website of ['http://www.example-hiring.test', 'https://www.example hiring.test', `https://${'a'.repeat(200)}.test`, 'https://localhost', 'www.example-hiring.test']) {
      const s = fakeStore();
      const r = await request(appAs(AS.admin, s.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: false, website, ta_access: false, expected_version: 1 });
      expect([website, r.status, r.body]).toEqual([website, 400, { error: 'invalid_request', field: 'website' }]);
      expect(s.names()).toEqual([]);
    }
    const s = fakeStore();
    const ok = await request(appAs(AS.admin, s.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: true, website: '  HTTPS://WWW.Example-Hiring.TEST/jobs ', ta_access: true, expected_version: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body.settings.version).toBe(2);
    expect(s.calls[0]).toEqual(['settingsWrite', [true, true, 'https://www.example-hiring.test/jobs', true, 1, ADMIN, 'admin', '2026-12-23T05:00:00.000Z']]);
    const cleared = fakeStore();
    await request(appAs(AS.admin, cleared.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: false, website: '   ', ta_access: false, expected_version: 2 });
    expect(cleared.calls[0][1][2]).toBeNull();
    const sql = fakeStore({ settingsWrite: () => ({ status: 'invalid_request', field: 'website' }) });
    expect((await request(appAs(AS.admin, sql.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: false, website: 'https://www.example-hiring.test', ta_access: false, expected_version: 1 })).body)
      .toEqual({ error: 'invalid_request', field: 'website' });
  });

  it('questions: no thread or candidate id in the answer', async () => {
    const s = fakeStore({
      questions: () => ({
        status: 'ok', since: '2026-11-23T05:00:00.000Z', total: 3, thread_id: 'leak',
        groups: [{
          topic: 'salary', heading: 'pay', count: 3, candidates: 2, christy: 1, lexy: 2, last_at: '2026-12-22T05:00:00.000Z',
          thread_id: 'leak', candidate_id: 'leak', text: 'leak',
          questions: [{ id: QUESTION, bot: 'lexy', job_mapping_id: JOB, job_title: 'Inside Sales Associate', created_at: '2026-12-22T05:00:00.000Z', thread_id: 'leak', candidate_id: 'leak', text: 'leak' }],
        }],
      }),
    });
    const r = await request(appAs(AS.admin, s.store)).get(`${P}/questions?bot=lexy&job=${JOB}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/thread_id|candidate_id|leak/);
    expect(r.body.groups[0]).toEqual({
      topic: 'salary', heading: 'pay', count: 3, candidates: 2, christy: 1, lexy: 2, last_at: '2026-12-22T05:00:00.000Z',
      questions: [{ id: QUESTION, bot: 'lexy', job_mapping_id: JOB, job_title: 'Inside Sales Associate', created_at: '2026-12-22T05:00:00.000Z' }],
    });
    // The window is the last 30 days.
    expect(s.calls[0]).toEqual(['questions', ['lexy', JOB, '2026-11-23T05:00:00.000Z']]);
    const w = await request(appAs(AS.admin, s.store)).get(`${P}/questions/${QUESTION}/words`);
    expect(Object.keys(w.body).sort()).toEqual(['bot', 'created_at', 'heading', 'id', 'job_title', 'text', 'topic']);
    expect(s.calls[1]).toEqual(['questionWords', [QUESTION, ADMIN, '2026-12-23T05:00:00.000Z']]);
    const d = await request(appAs(AS.admin, s.store)).post(`${P}/questions/${QUESTION}/dismiss`).send({});
    expect([d.status, d.body]).toEqual([200, { ok: true }]);
  });

  it('errors never echo the request', async () => {
    const marker = 'MARKER-q7x9';
    const s = fakeStore();
    const bad = [
      await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: marker, heading: 'location', question: null, body: marker }),
      await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: null, heading: 'location', question: null, body: `${marker} 4.5L` }),
      await request(appAs(AS.admin, s.store)).get(`${P}/items?bot=${marker}`),
      await request(appAs(AS.admin, s.store)).post(`${P}/check`).send({ heading: 'company', bot: 'both', question: null, body: `${marker} tell candidates 6L`, extra: marker }),
      await request(appAs(AS.admin, s.store)).post(`${P}/try`).send({ bot: 'christy', job_mapping_id: null, use: 'live', chat: [{ from: 'candidate', text: marker }] }),
    ];
    for (const r of bad) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(r.body)).not.toContain(marker);
    }
    // The live check itself answers 200 with the blocks, still without the text.
    const check = await request(appAs(AS.admin, s.store)).post(`${P}/check`).send({ heading: 'company', bot: 'both', question: null, body: `${marker} tell candidates 6L` });
    expect(check.status).toBe(200);
    expect(check.body.blocked.length).toBeGreaterThan(0);
    expect(JSON.stringify(check.body)).not.toContain(marker);
    expect(s.names()).toEqual([]);
  });

  it('a missing SQL function answers 503 knowledge_unavailable', async () => {
    const s = fakeStore({
      list: () => ({ status: 'not_deployed' }), save: () => ({ status: 'db_error' }), history: () => ({ status: 'bad_answer' }),
      overview: () => ({ status: 'not_deployed' }), tryItems: () => ({ status: 'not_deployed' }),
    });
    const app = appAs(AS.admin, s.store);
    expect((await request(app).get(`${P}/items`)).body).toEqual({ error: 'knowledge_unavailable' });
    expect((await request(app).get(`${P}/history`)).status).toBe(503);
    expect((await request(app).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: null, heading: 'location', question: null, body: 'Near the metro.' })).status).toBe(503);
    expect((await request(app).post(`${P}/try`).send(ROUTES[14][2] as object)).body).toEqual({ error: 'knowledge_unavailable' });
    const o = await request(app).get(`${P}/overview`);
    expect([o.status, o.body.deployed, o.body.settings.enabled, o.body.jobs]).toEqual([200, false, false, []]);
    // A store that throws is a closed 503 as well.
    const t = fakeStore({ list: () => { throw new Error('boom'); } });
    expect((await request(appAs(AS.admin, t.store)).get(`${P}/items`)).body).toEqual({ error: 'knowledge_unavailable' });
  });
});

describe('M057 routes: API fix round', () => {
  it('hidden characters are removed before the check and the clean text is saved (review M5)', async () => {
    const s = fakeStore();
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({
      bot: 'christy', job_mapping_id: JOB, heading: 'location', question: 'Wh\u200bere is it?\u202e', body: 'The office\u200b is in\t HSR\ufeff Layout.\u0007',
    });
    expect(r.status).toBe(201);
    expect(s.calls[0]![1][0]).toMatchObject({ question: 'Where is it?', body: 'The office is in  HSR Layout.' });
    // Zero-width inside a word cannot hide it from the check.
    const hidden = await request(appAs(AS.admin, s.store)).post(`${P}/check`).send({ heading: 'after', bot: 'both', question: null, body: 'Res\u200bults come in 2 days.' });
    expect(hidden.body.blocked.map((b: { reason: string }) => b.reason)).toContain('results');
  });

  it('SQL\'s own person_name (the source candidate\'s name) has its own message (database fix round 2)', async () => {
    const s = fakeStore({ save: () => ({ status: 'blocked_text', reasons: ['person_name'] }) });
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'Near the metro.', source_question_id: QUESTION });
    expect([r.status, r.body]).toEqual([422, { error: 'blocked_text', reasons: [
      { reason: 'person_name', field: 'body', message: "This contains the candidate's name. Knowledge must not name a candidate.", about: 'candidate_name' },
    ] }]);
    // A resolved or old question (database fix round 1 and 6) is a 404 question.
    const q = fakeStore({ save: () => ({ status: 'not_found', what: 'question' }), questionWords: () => ({ status: 'not_found', what: 'question' }) });
    expect((await request(appAs(AS.admin, q.store)).post(`${P}/items`).send({ bot: 'christy', job_mapping_id: JOB, heading: 'location', question: null, body: 'Near the metro.', source_question_id: QUESTION })).body)
      .toEqual({ error: 'not_found', what: 'question' });
    expect((await request(appAs(AS.admin, q.store)).get(`${P}/questions/${QUESTION}/words`)).body).toEqual({ error: 'not_found', what: 'question' });
  });

  it('make live: a working copy edited since the caller read it is a 409 (review M3)', async () => {
    const s = fakeStore({ item: () => ({ status: 'ok', item: itemJson({ version: 3 }) }) });
    const r = await request(appAs(AS.admin, s.store)).post(`${P}/items/${ITEM}/live`).send({ expected_version: 2 });
    expect([r.status, r.body]).toEqual([409, { error: 'version_conflict', version: 3 }]);
    expect(s.names()).toEqual(['item']);
  });

  it('settings: punycode, an all-number host and // after the host are refused (database fix round 5)', async () => {
    for (const website of ['https://xn--80ak6aa92e.com', 'https://www.xn--e1afmkfd.test/jobs', 'https://1.2.3.4', 'https://good.example//evil.example']) {
      const s = fakeStore();
      const r = await request(appAs(AS.admin, s.store)).put(`${P}/settings`).send({ enabled: true, pay_allowed: false, website, ta_access: false, expected_version: 1 });
      expect([website, r.status, r.body]).toEqual([website, 400, { error: 'invalid_request', field: 'website' }]);
      expect(s.names()).toEqual([]);
    }
  });
});

describe('M057 store: RPC names and argument names match 0238 (review minor 11)', () => {
  const sql = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations/0238_whatsapp_bot_knowledge.sql'), 'utf8');
  const sqlParams = (fn: string): string[] => {
    const m = new RegExp(`create or replace function screening_v2\\.${fn}\\(([^)]*)\\)`, 'i').exec(sql);
    if (m === null) throw new Error(`${fn} not in 0238`);
    return m[1]!.split(',').map((x) => x.trim()).filter(Boolean).map((x) => x.split(/\s+/)[0]!);
  };
  const oq = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations/0222_whatsapp_lexy.sql'), 'utf8');

  it('every store method calls the right function with exactly its parameter names, in order', async () => {
    const rpc: Array<[string, Record<string, unknown>]> = [];
    const client = { rpc: async (fn: string, args: Record<string, unknown>) => { rpc.push([fn, args]); return { data: { status: 'ok', items: [] }, error: null }; } };
    const st = createSupabaseKnowledgeStore(client as never);
    const now = '2026-12-23T05:00:00.000Z';
    await st.overview(now);
    await st.list('christy', JOB, false);
    await st.save({ id: null, bot: 'christy', jobMappingId: JOB, heading: 'location', question: null, body: 'x', sourceQuestionId: null, expectedVersion: null }, ADMIN, now);
    await st.makeLive(ITEM, 1, ADMIN, 'admin', now);
    await st.archive(ITEM, 1, ADMIN, 'admin', now);
    await st.restore(ITEM, REV, 1, ADMIN, now);
    await st.history(ITEM, null, 10);
    await st.settingsRead();
    await st.settingsWrite(true, false, null, false, 1, ADMIN, 'admin', now);
    await st.questions('lexy', JOB, now);
    await st.questionWords(QUESTION, ADMIN, now);
    await st.tryItems('christy', JOB, true);
    await st.forThread(ITEM);
    await st.forInvite(ITEM);
    for (const [fn, args] of rpc) expect([fn, Object.keys(args)]).toEqual([fn, sqlParams(fn)]);
    expect(rpc.length).toBe(14);
    // Dismiss reuses 0222's resolver unchanged.
    rpc.length = 0;
    await st.questionDismiss(QUESTION, ADMIN, now);
    const m = /create or replace function screening_v2\.whatsapp_open_question_resolve\(([^)]*)\)/i.exec(oq);
    expect(Object.keys(rpc[0]![1])).toEqual(m![1]!.split(',').map((x) => x.trim().split(/\s+/)[0]));
    expect(rpc[0]![1].p_op).toBe('dismiss');
  });

  it('item() reads the non-archived list (complete, at most 500), and the archived one only when asked (review M3)', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rows = (archived: boolean) => Array.from({ length: archived ? 500 : 3 }, (_, i) => ({ id: archived ? `a-${i}` : `o-${i}` }));
    const client = { rpc: async (_fn: string, args: Record<string, unknown>) => {
      calls.push(args);
      return { data: { status: 'ok', items: rows(args.p_include_archived === true), total: 600 }, error: null };
    } };
    const st = createSupabaseKnowledgeStore(client as never);
    expect(await st.item('o-2')).toEqual({ status: 'ok', item: { id: 'o-2' } });
    expect(calls).toEqual([{ p_bot: null, p_job_mapping_id: null, p_include_archived: false }]);
    expect(await st.item('a-7')).toEqual({ status: 'not_found', what: 'item' });
    expect(await st.item('a-7', true)).toEqual({ status: 'ok', item: { id: 'a-7' } });
  });
});
