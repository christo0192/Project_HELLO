/**
 * M052: the WhatsApp page's staff API (routes/whatsapp-staff.ts) and the candidate page panel
 * (GET /api/candidates/:id/whatsapp): real authorization behind the real gates of app.ts, in their
 * order (sharedViewerGate, then viewerReadOnly, then the route's requireRole), for a viewer, an
 * interviewer on someone else's candidate, an admin, a shared view-only visitor and someone signed out.
 * The SQL is a recording fake; the database rules are proven by app/supabase/tests/whatsapp_lexy_assert.sql
 * and the whole path by whatsapp-lexy-e2e.test.ts. All people, numbers and ids are invented.
 */
import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const db: { tables: Record<string, Row[]>; rpc: (name: string, args: Row) => { data: unknown; error: unknown } } = {
  tables: {},
  rpc: () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }),
};

/** The few PostgREST builder calls these routes make, over in-memory rows. */
function builder(table: string): unknown {
  const filters: ((r: Row) => boolean)[] = [];
  let single = false;
  const b: Record<string, unknown> = {};
  const self = (fn: (...a: never[]) => void) => (...a: never[]) => { fn(...a); return b; };
  b.select = self(() => undefined);
  b.eq = self((c: string, v: unknown) => { filters.push((r) => r[c] === v); });
  b.in = self((c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); });
  b.maybeSingle = self(() => { single = true; });
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    const rows = (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
    const out = single ? { data: rows[0] ?? null, error: null } : { data: rows, error: null };
    return Promise.resolve(out).then(resolve, reject);
  };
  return b;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: Row) => db.rpc(name, args),
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const { candidatesRouter } = await import('../routes/candidates.js');
const { createWhatsappStaffRouter, hasContactOrLink } = await import('../routes/whatsapp-staff.js');
const { sharedViewerGate } = await import('../lib/shared-viewer-routes.js');
const { viewerReadOnly } = await import('../lib/rbac.js');
const { loadWhatsappConfig } = await import('../integrations/whatsapp/config.js');
const { LEXY_INVITE_TEMPLATE_BODY } = await import('../integrations/whatsapp/texts.js');
type Store = import('../integrations/whatsapp/store.js').WhatsappStaffStore;

const ADMIN = '0b000000-0000-4000-8000-0000000000a1';
const INTERVIEWER = '0b000000-0000-4000-8000-0000000000b1';
const OTHER_INTERVIEWER = '0b000000-0000-4000-8000-0000000000b2';
const VIEWER = '0b000000-0000-4000-8000-0000000000c1';
const CAND_MINE = '0b000000-0000-4000-8000-000000000d01';
const CAND_OTHER = '0b000000-0000-4000-8000-000000000d02';
const LINK_MINE = '0b000000-0000-4000-8000-000000000e01';
const LINK_OTHER = '0b000000-0000-4000-8000-000000000e02';
const THREAD = '0b000000-0000-4000-8000-000000000f01';
const INVITE = '0b000000-0000-4000-8000-000000000f02';
const QUESTION = '0b000000-0000-4000-8000-000000000f03';
const ANSWER = '0b000000-0000-4000-8000-000000000f04';
const JOB = '0b000000-0000-4000-8000-000000000f05';
const PHONE = '+919999300001';

type Who = { role: 'admin' | 'interviewer' | 'viewer'; id: string; shared?: boolean } | null;
const AS = {
  admin: { role: 'admin', id: ADMIN } as Who,
  interviewer: { role: 'interviewer', id: INTERVIEWER } as Who,
  viewer: { role: 'viewer', id: VIEWER } as Who,
  shared: { role: 'viewer', id: VIEWER, shared: true } as Who,
};

function fakeStore(over: Partial<Record<keyof Store, (...a: never[]) => unknown>> = {}) {
  const calls: [string, unknown[]][] = [];
  const answers: Record<keyof Store, (...a: never[]) => unknown> = {
    overview: () => ({
      status: 'ok', version: 7,
      switches: { warm: false, cold: false, tests: false, paused: false, pause_reason: null, cold_rule_in_force: false,
        lexy_manual: true, lexy_auto: false, lexy_auto_held: false, lexy_auto_held_reason: null, test_numbers_count: 1 },
      sender: { healthy: true, last_beat_at: '2026-12-18T05:00:00Z' },
      today: { used: 3, christy: { warm: 1, cold: 0 }, lexy: { invites: 2, reminders: 0 } },
      needs_team: 1, open_questions: 2, jobs_without_r1: [{ job_mapping_id: JOB, title: 'Invented Job' }],
    }),
    setLexySwitch: () => ({ status: 'ok', version: 8 }),
    setChristySwitch: () => ({ status: 'ok', version: 8 }),
    conversationList: () => ({ status: 'ok', items: [{ thread_id: THREAD, candidate_id: CAND_MINE, name: 'Rohan Invented', job_title: 'Inside Sales Associate', bot: 'lexy', lane: 'lexy', state: 'invited', needs_team: false, last_activity_at: '2026-12-18T05:00:00Z', last_from: 'lexy' }], next_cursor: null }),
    conversationView: () => ({
      status: 'ok',
      thread: { id: THREAD, bot: 'lexy', lane: 'lexy', state: 'talking', needs_team: false, candidate_id: CAND_MINE, name: 'Rohan Invented', job_title: 'Inside Sales Associate', opted_out: false },
      invite: { id: INVITE, state: 'expired', source: 'manual', requested_at: '2026-12-10T05:00:00Z', invite_sent_at: '2026-12-10T05:01:00Z', reminder_sent_at: null, link_sent_at: null, booked_at: null, closed_reason: 'expired', closed_at: '2026-12-15T05:01:00Z', refused_code: null },
      messages: [
        { id: 'a1', at: '2026-12-10T05:01:00Z', from: 'lexy', kind: 'template', code: 'lexy_invite', text: null, status: 'read' },
        { id: 'a2', at: '2026-12-10T05:05:00Z', from: 'candidate', kind: 'text', code: null, text: 'how do I book?', status: null },
        { id: 'a3', at: '2026-12-10T05:05:30Z', from: 'lexy', kind: 'text', code: 'lexy_link', text: null, status: 'sent' },
        { id: 'a4', at: '2026-12-10T05:06:00Z', from: 'lexy', kind: 'text', code: 'lexy_unknown', text: null, status: 'sent' },
      ],
      window_open_until: '2026-12-11T05:05:00Z',
    }),
    conversationDone: () => ({ status: 'ok' }),
    questionList: () => ({ status: 'ok', items: [{ id: QUESTION, thread_id: THREAD, candidate_id: CAND_MINE, bot: 'lexy', topic: 'salary', job_mapping_id: JOB, job_title: 'Inside Sales Associate', text: 'what is the salary?', created_at: '2026-12-10T05:06:00Z' }], next_cursor: null }),
    questionResolve: () => ({ status: 'ok' }),
    answersList: () => ({ status: 'ok', items: [{ id: ANSWER, bot: 'lexy', job_mapping_id: null, job_title: null, question: 'Is it remote?', answer: 'The role is office based.', status: 'active', version: 1, updated_at: '2026-12-10T05:06:00Z' }] }),
    answersWrite: () => ({ status: 'ok', id: ANSWER, version: 2 }),
    lexyRequest: (items: never) => ({ status: 'ok', items: (items as unknown as { application_link_id: string }[]).map((i) => ({ ref: i.application_link_id, result: 'queued', invite_id: INVITE })) }),
    lexyEligible: () => ({ status: 'ok', items: [{ application_link_id: LINK_MINE, candidate_id: CAND_MINE, name: 'Rohan Invented', can_invite: true, code: null }], next_cursor: null }),
    lexyInviteAgain: () => ({ status: 'ok' }),
    lexyTestNumber: () => ({ status: 'ok', count: 1, version: 8 }),
    candidateView: () => ({ first_name: 'Rohan', threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK_MINE } }),
    ...over,
  } as Record<keyof Store, (...a: never[]) => unknown>;
  const store = {} as Record<string, unknown>;
  for (const [k, fn] of Object.entries(answers)) {
    store[k] = vi.fn(async (...a: unknown[]) => { calls.push([k, a]); return (fn as (...x: unknown[]) => unknown)(...a); });
  }
  return { store: store as unknown as Store, calls };
}

/** The real gates of app.ts, in their order, behind a fake sign-in. */
function appAs(who: Who, s: Store, env: NodeJS.ProcessEnv = {}) {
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
  app.use('/api/whatsapp', createWhatsappStaffRouter({
    store: () => s,
    config: () => loadWhatsappConfig({ WHATSAPP_DAILY_CAP: '200', WHATSAPP_LEXY_DAILY_CAP: '100', WHATSAPP_CHRISTY_RESERVE: '100', ...env }),
    booking: () => ({ publicOn: true, bookUrl: 'https://hiku.example.test/book', requireR1Stage: false }),
    clock: () => new Date('2026-12-18T05:00:00Z'),
  }));
  app.use('/api/candidates', candidatesRouter);
  return app;
}

beforeEach(() => {
  db.tables = {
    candidates: [
      { id: CAND_MINE, owner_id: INTERVIEWER },
      { id: CAND_OTHER, owner_id: OTHER_INTERVIEWER },
    ],
    ashby_application_links: [
      { id: LINK_MINE, candidate_id: CAND_MINE },
      { id: LINK_OTHER, candidate_id: CAND_OTHER },
    ],
  };
  db.rpc = () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
});

describe('who may do what', () => {
  it('signed out: 401 on every route, before anything is read', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(null, store);
    for (const [m, p] of [['get', '/api/whatsapp/overview'], ['post', '/api/whatsapp/switches'], ['post', '/api/whatsapp/lexy/invites'], ['get', `/api/candidates/${CAND_MINE}/whatsapp`]] as const) {
      const r = await request(app)[m](p).send({});
      expect(r.status, p).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it('signed out against the REAL app: the auth middleware answers 401 on every /api/whatsapp route', async () => {
    const { createApp } = await import('../app.js');
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173' });
    for (const [m, p] of [
      ['get', '/api/whatsapp/overview'], ['post', '/api/whatsapp/switches'], ['get', '/api/whatsapp/conversations'],
      ['get', `/api/whatsapp/conversations/${THREAD}`], ['post', `/api/whatsapp/conversations/${THREAD}/done`],
      ['get', '/api/whatsapp/questions'], ['post', `/api/whatsapp/questions/${QUESTION}/dismiss`],
      ['get', '/api/whatsapp/answers'], ['post', '/api/whatsapp/answers'], ['put', `/api/whatsapp/answers/${ANSWER}`],
      ['post', `/api/whatsapp/answers/${ANSWER}/archive`], ['post', '/api/whatsapp/lexy/invites'],
      ['get', `/api/whatsapp/lexy/eligible?job_mapping_id=${JOB}`], ['post', `/api/whatsapp/lexy/invites/${INVITE}/again`],
      ['post', '/api/whatsapp/lexy/test-numbers'], ['post', '/api/whatsapp/lexy/test-numbers/clear'],
      ['get', `/api/candidates/${CAND_MINE}/whatsapp`],
    ] as const) {
      const r = await request(app)[m](p).send({});
      expect([r.status, r.body?.error?.type], p).toEqual([401, 'authentication_error']);
    }
  }, 60_000);

  it('a shared view-only visitor gets the uniform 403 on every WhatsApp route, reads included', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.shared, store);
    for (const p of ['/api/whatsapp/overview', '/api/whatsapp/conversations', `/api/whatsapp/conversations/${THREAD}`, '/api/whatsapp/questions', '/api/whatsapp/answers', `/api/candidates/${CAND_MINE}/whatsapp`]) {
      const r = await request(app).get(p);
      expect(r.status, p).toBe(403);
      expect(r.body.error.type).toBe('authorization_error');
    }
    expect((await request(app).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_MINE] })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('a viewer reads everything but writes nothing', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.viewer, store);
    for (const p of ['/api/whatsapp/overview', '/api/whatsapp/conversations', `/api/whatsapp/conversations/${THREAD}`, '/api/whatsapp/questions', '/api/whatsapp/answers']) {
      expect((await request(app).get(p)).status, p).toBe(200);
    }
    const writes: [string, unknown][] = [
      ['/api/whatsapp/switches', { switch: 'lexy_manual', on: true, expected_version: 7 }],
      ['/api/whatsapp/lexy/invites', { application_link_ids: [LINK_MINE] }],
      ['/api/whatsapp/answers', { bot: 'lexy', job_mapping_id: null, question: 'q?', answer: 'a.' }],
      [`/api/whatsapp/conversations/${THREAD}/done`, {}],
      [`/api/whatsapp/questions/${QUESTION}/dismiss`, {}],
      [`/api/whatsapp/lexy/invites/${INVITE}/again`, {}],
      ['/api/whatsapp/lexy/test-numbers', { phone: PHONE, expected_version: 7 }],
    ];
    for (const [p, b] of writes) expect((await request(app).post(p).send(b as object)).status, p).toBe(403);
    expect((await request(app).get(`/api/whatsapp/lexy/eligible?job_mapping_id=${JOB}`)).status).toBe(403);
    expect(calls.map((c) => c[0]).filter((n) => !['overview', 'conversationList', 'conversationView', 'questionList', 'answersList'].includes(n))).toEqual([]);
    // Viewers and admins read unscoped.
    expect(calls.find((c) => c[0] === 'conversationList')![1][0]).toBeNull();
  });

  it('an interviewer gets 403 from every route of the WhatsApp page, which is hidden from them, and nothing is read (M056)', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.interviewer, store);
    for (const p of ['/api/whatsapp/overview', '/api/whatsapp/conversations', `/api/whatsapp/conversations/${THREAD}`, '/api/whatsapp/questions', '/api/whatsapp/answers', `/api/whatsapp/lexy/eligible?job_mapping_id=${JOB}`]) {
      const r = await request(app).get(p);
      expect(r.status, p).toBe(403);
      // The body every refused role gets from requireRole.
      expect(r.body, p).toEqual({ error: { type: 'authorization_error', message: 'Insufficient permissions' } });
    }
    expect(calls).toEqual([]);
  });

  it('an admin: the page\'s reads carry the filters and no owner', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    await request(app).get('/api/whatsapp/conversations?bot=lexy&needs_team=true');
    expect(calls.find((c) => c[0] === 'conversationList')![1].slice(0, 2)).toEqual([null, { bot: 'lexy', needs_team: true }]);
    await request(app).get(`/api/whatsapp/conversations/${THREAD}`);
    expect(calls.find((c) => c[0] === 'conversationView')![1]).toEqual([THREAD, null]);
    await request(app).get('/api/whatsapp/questions');
    expect(calls.find((c) => c[0] === 'questionList')![1][0]).toBeNull();
    await request(app).get(`/api/whatsapp/lexy/eligible?job_mapping_id=${JOB}`);
    expect(calls.find((c) => c[0] === 'lexyEligible')![1].slice(0, 2)).toEqual([JOB, null]);
  });

  it('an interviewer invites anyone\'s candidate, as the candidate page does (M056); no switches or answers', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.interviewer, store);

    // Someone else's candidate is invited too; only a link that does not exist is refused.
    const LINK_NONE = '0e000000-0000-4000-8000-0000000000ff';
    const inv = await request(app).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_MINE, LINK_OTHER, LINK_NONE] });
    expect(inv.status).toBe(200);
    expect(inv.body.results).toEqual([
      { application_link_id: LINK_MINE, outcome: 'queued', code: null, invite_id: INVITE },
      { application_link_id: LINK_OTHER, outcome: 'queued', code: null, invite_id: INVITE },
      { application_link_id: LINK_NONE, outcome: 'refused', code: 'not_found', invite_id: null },
    ]);
    const req = calls.find((c) => c[0] === 'lexyRequest')![1];
    expect(req.slice(0, 4)).toEqual([[{ application_link_id: LINK_MINE }, { application_link_id: LINK_OTHER }], 'bulk', INTERVIEWER, true]);

    const onlyMissing = fakeStore();
    const r2 = await request(appAs(AS.interviewer, onlyMissing.store)).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_NONE] });
    expect(r2.body.results).toEqual([{ application_link_id: LINK_NONE, outcome: 'refused', code: 'not_found', invite_id: null }]);
    expect(onlyMissing.calls.filter((c) => c[0] === 'lexyRequest')).toEqual([]);

    for (const [p, b] of [
      ['/api/whatsapp/switches', { switch: 'lexy_manual', on: true, expected_version: 7 }],
      ['/api/whatsapp/answers', { bot: 'lexy', job_mapping_id: null, question: 'q?', answer: 'a.' }],
      [`/api/whatsapp/lexy/invites/${INVITE}/again`, {}],
      ['/api/whatsapp/lexy/test-numbers/clear', { expected_version: 7 }],
    ] as const) {
      expect((await request(app).post(p).send(b)).status, p).toBe(403);
    }
  });

  it('an interviewer reads the panel of someone else\'s candidate (M056); a missing candidate is 404 and nothing is read', async () => {
    let rpcs = 0;
    db.rpc = () => { rpcs += 1; return { data: { first_name: 'X', threads: [] }, error: null }; };
    const { store } = fakeStore();
    const app = appAs(AS.interviewer, store);
    expect((await request(app).get('/api/candidates/0c000000-0000-4000-8000-0000000000ff/whatsapp')).status).toBe(404);
    expect(rpcs).toBe(0);
    expect((await request(app).get(`/api/candidates/${CAND_OTHER}/whatsapp`)).status).toBe(200);
    expect(rpcs).toBe(1);
    expect((await request(app).get(`/api/candidates/${CAND_MINE}/whatsapp`)).status).toBe(200);
    expect(rpcs).toBe(2);
  });

  it('an admin: switches by family with compare-and-set; conflicts and refusals are plain codes', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    let r = await request(app).post('/api/whatsapp/switches').send({ switch: 'lexy_auto', on: true, expected_version: 7 });
    expect(r.body).toEqual({ status: 'ok', version: 8 });
    expect(calls.at(-1)).toEqual(['setLexySwitch', ['lexy_auto', true, 7, ADMIN, '2026-12-18T05:00:00.000Z']]);
    r = await request(app).post('/api/whatsapp/switches').send({ switch: 'warm', on: false, expected_version: 8 });
    expect(calls.at(-1)![0]).toBe('setChristySwitch');
    const conflict = fakeStore({ setLexySwitch: () => ({ status: 'version_conflict', version: 9 }) });
    r = await request(appAs(AS.admin, conflict.store)).post('/api/whatsapp/switches').send({ switch: 'lexy_manual', on: true, expected_version: 7 });
    expect([r.status, r.body]).toEqual([409, { error: 'version_conflict', version: 9 }]);
    const refused = fakeStore({ setChristySwitch: () => ({ status: 'sender_not_running', version: 7 }) });
    r = await request(appAs(AS.admin, refused.store)).post('/api/whatsapp/switches').send({ switch: 'cold', on: true, expected_version: 7 });
    expect([r.status, r.body]).toEqual([422, { error: 'refused', code: 'sender_not_running' }]);
    r = await request(app).post('/api/whatsapp/switches').send({ switch: 'everything', on: true, expected_version: 7 });
    expect([r.status, r.body]).toEqual([400, { error: 'invalid_request' }]);
  });
});

describe('what the routes answer', () => {
  it('the overview joins the SQL counts with the caps, the booking page and what the caller may do', async () => {
    const { store } = fakeStore();
    const r = await request(appAs(AS.admin, store)).get('/api/whatsapp/overview');
    expect(r.status).toBe(200);
    expect(r.body.switches.lexy).toEqual({ manual: true, auto: false, auto_held: false, auto_held_reason: null, auto_held_at: null, test_numbers_count: 1 });
    expect(r.body.today).toEqual({ total_cap: 200, used: 3, christy: { warm: 1, cold: 0 }, lexy: { invites: 2, reminders: 0 }, lexy_cap: 100, reserve: 100 });
    expect(r.body.config).toEqual({ can_send: false, webhook: false, chat_enabled: false, public_booking_on: true, lexy_reminder_on: false });
    expect(r.body.jobs_without_r1).toEqual([{ job_mapping_id: JOB, job_title: 'Invented Job' }]);
    expect(r.body.caller).toEqual({ role: 'admin', can_switch: true, can_invite: true, can_edit_answers: true });
    const asViewer = await request(appAs(AS.viewer, store)).get('/api/whatsapp/overview');
    expect(asViewer.body.caller).toEqual({ role: 'viewer', can_switch: false, can_invite: false, can_edit_answers: false });
  });

  it('F9: before 0222 is applied the reads are empty and the writes 503', async () => {
    const missing = () => ({ status: 'not_deployed' });
    const { store } = fakeStore({ overview: missing, conversationList: missing, questionList: missing, answersList: missing, conversationView: missing, setLexySwitch: missing, lexyRequest: missing });
    const app = appAs(AS.admin, store);
    expect((await request(app).get('/api/whatsapp/conversations')).body).toEqual({ items: [], next_cursor: null });
    expect((await request(app).get('/api/whatsapp/questions')).body).toEqual({ items: [], next_cursor: null });
    expect((await request(app).get('/api/whatsapp/answers')).body).toEqual({ items: [], max_active: 200 });
    expect((await request(app).get(`/api/whatsapp/conversations/${THREAD}`)).status).toBe(404);
    const ov = await request(app).get('/api/whatsapp/overview');
    expect([ov.status, ov.body.switches.lexy.manual, ov.body.today.used]).toEqual([200, false, 0]);
    expect((await request(app).post('/api/whatsapp/switches').send({ switch: 'lexy_manual', on: true, expected_version: 1 })).status).toBe(503);
    expect((await request(app).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_MINE] })).status).toBe(503);
  });

  it('a conversation renders our codes from texts.ts, inserts the booking link by code, and never shows a number', async () => {
    const { store } = fakeStore();
    const r = await request(appAs(AS.admin, store)).get(`/api/whatsapp/conversations/${THREAD}`);
    expect(r.status).toBe(200);
    expect(r.body.messages.map((m: { from: string }) => m.from)).toEqual(['lexy', 'candidate', 'lexy', 'lexy']);
    expect(r.body.messages[0].text).toBe(LEXY_INVITE_TEMPLATE_BODY.replace('{{1}}', 'Rohan').replace('{{2}}', 'Inside Sales Associate'));
    expect(r.body.messages[2].text).toContain('https://hiku.example.test/book');
    expect(r.body.messages[3].text).toBe("I don't have that detail right now, but I can help with questions about the role or the next step");
    expect(r.body.invite.can_invite_again).toBe(true);
    const viewer = await request(appAs(AS.viewer, store)).get(`/api/whatsapp/conversations/${THREAD}`);
    expect(viewer.body.invite.can_invite_again).toBe(false);
    expect(JSON.stringify(r.body)).not.toMatch(/\+91|wamid/);
  });

  it('approved answers: no link, email or phone number; an add can mark its question answered', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    for (const answer of ['See https://example.com/pay', 'Write to hr@example.com', 'Call +91 99999 30000', 'visit www.example.in']) {
      const r = await request(app).post('/api/whatsapp/answers').send({ bot: 'lexy', job_mapping_id: null, question: 'Pay?', answer });
      expect([r.status, r.body], answer).toEqual([422, { error: 'refused', code: 'contact_in_text' }]);
    }
    expect(calls.filter((c) => c[0] === 'answersWrite')).toEqual([]);
    const ok = await request(app).post('/api/whatsapp/answers').send({ bot: 'both', job_mapping_id: JOB, question: 'Is it remote?', answer: 'It is office based, five days a week.', question_id: QUESTION });
    expect(ok.body).toEqual({ status: 'ok', id: ANSWER, version: 2 });
    expect(calls.find((c) => c[0] === 'questionResolve')![1].slice(0, 4)).toEqual([QUESTION, 'answered', ANSWER, ADMIN]);
    const edit = await request(app).put(`/api/whatsapp/answers/${ANSWER}`).send({ bot: 'lexy', job_mapping_id: null, question: 'Remote?', answer: 'Office based.', expected_version: 2 });
    expect(edit.status).toBe(200);
    expect(calls.filter((c) => c[0] === 'answersWrite').at(-1)![1].slice(0, 7)).toEqual(['edit', ANSWER, 'lexy', null, 'Remote?', 'Office based.', 2]);
    const tooMany = fakeStore({ answersWrite: () => ({ status: 'too_many' }) });
    const r = await request(appAs(AS.admin, tooMany.store)).post('/api/whatsapp/answers').send({ bot: 'lexy', job_mapping_id: null, question: 'Q?', answer: 'A.' });
    expect([r.status, r.body]).toEqual([422, { error: 'refused', code: 'too_many' }]);
    expect(hasContactOrLink('Interviews are in English and take place on Google Meet.')).toBe(false);
    // The SQL rule (0222 whatsapp_text_has_contact): a salary range with spaces is not a phone number.
    expect(hasContactOrLink('The band is 10000 - 20000 a month.')).toBe(false);
    expect(hasContactOrLink('Visit example.com for more.')).toBe(true);
  });

  it('test numbers: only the digest reaches SQL; the number is never echoed, even when refused', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    const r = await request(app).post('/api/whatsapp/lexy/test-numbers').send({ phone: PHONE, expected_version: 7 });
    expect(r.body).toEqual({ status: 'ok', count: 1, version: 8 });
    expect(calls.at(-1)![1].slice(0, 4)).toEqual(['add', createHash('sha256').update(PHONE, 'utf8').digest('hex'), 7, ADMIN]);
    expect(JSON.stringify(calls)).not.toContain(PHONE);
    const bad = await request(app).post('/api/whatsapp/lexy/test-numbers').send({ phone: '+1 555 0100 222', expected_version: 7 });
    expect([bad.status, bad.body]).toEqual([400, { error: 'invalid_request' }]);
    const clear = await request(app).post('/api/whatsapp/lexy/test-numbers/clear').send({ expected_version: 8 });
    expect(clear.status).toBe(200);
    expect(calls.at(-1)![1].slice(0, 3)).toEqual(['clear', null, 8]);
  });

  it('invites: 1 to 50 unique ids, sanitized refusal codes, one per id in the order given', async () => {
    const { store } = fakeStore({ lexyRequest: () => ({ status: 'ok', items: [{ ref: LINK_MINE, result: 'refused', code: 'christy_in_progress' }] }) });
    const app = appAs(AS.admin, store);
    const r = await request(app).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_MINE] });
    expect(r.body.results).toEqual([{ application_link_id: LINK_MINE, outcome: 'refused', code: 'christy_in_progress', invite_id: null }]);
    for (const b of [{ application_link_ids: [] }, { application_link_ids: [LINK_MINE, LINK_MINE] }, { application_link_ids: Array.from({ length: 51 }, () => LINK_MINE) }, { application_link_ids: ['not-a-uuid'] }, { application_link_ids: [LINK_MINE], extra: 1 }]) {
      expect((await request(app).post('/api/whatsapp/lexy/invites').send(b)).body).toEqual({ error: 'invalid_request' });
    }
  });

  it('fix round F6: a request Christy holds answers outcome waiting (the invite is stored and stays requested)', async () => {
    const { store } = fakeStore({ lexyRequest: () => ({ status: 'ok', items: [{ ref: LINK_MINE, result: 'waiting', code: 'christy_in_progress', invite_id: INVITE }] }) });
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [LINK_MINE] });
    expect(r.body.results).toEqual([{ application_link_id: LINK_MINE, outcome: 'waiting', code: 'christy_in_progress', invite_id: INVITE }]);
  });

  it('fix round F6: the OpenAPI entry lists the waiting outcome', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const yaml = readFileSync(resolve(__dirname, '../../openapi/openapi.yaml'), 'utf8');
    const at = yaml.indexOf('operationId: inviteToLexy');
    expect(at).toBeGreaterThan(0);
    expect(yaml.slice(at, at + 3000)).toContain('outcome: { type: string, enum: [queued, exists, waiting, refused] }');
  });

  it('fix round minor 7: "Send again" follows the view\'s can_invite_again (expired, not re-sent yet), admins only', async () => {
    const view = (inv: Record<string, unknown>) => fakeStore({ conversationView: () => ({
      status: 'ok',
      thread: { id: THREAD, bot: 'lexy', lane: 'lexy', state: 'talking', needs_team: false, candidate_id: CAND_MINE, name: 'Rohan Invented', job_title: 'Inside Sales Associate', opted_out: false },
      invite: { id: INVITE, state: 'expired', source: 'manual', closed_reason: 'expired', refused_code: null, ...inv },
      messages: [],
      window_open_until: null,
    }) }).store;
    const get = async (who: Who, inv: Record<string, unknown>) => (await request(appAs(who, view(inv))).get(`/api/whatsapp/conversations/${THREAD}`)).body.invite;
    expect((await get(AS.admin, { again_at: null, can_invite_again: true })).can_invite_again).toBe(true);
    // Already sent again once: the SQL would answer 422, so the action is not offered.
    expect((await get(AS.admin, { again_at: '2026-12-16T05:00:00Z', can_invite_again: false })).can_invite_again).toBe(false);
    expect((await get(AS.viewer, { again_at: null, can_invite_again: true })).can_invite_again).toBe(false);
    // The dead "refused daily_cap" branch is gone.
    expect((await get(AS.admin, { state: 'refused', closed_reason: 'refused', refused_code: 'daily_cap', can_invite_again: false })).can_invite_again).toBe(false);
    // An older view without the flag: expired and never re-sent still offers it, re-sent does not.
    expect((await get(AS.admin, { again_at: null })).can_invite_again).toBe(true);
    expect((await get(AS.admin, { again_at: '2026-12-16T05:00:00Z' })).can_invite_again).toBe(false);
  });

  it('the candidate panel: every lane rendered, the Lexy button state, and the 0216 read before 0222 (F9)', async () => {
    db.rpc = (name) => name === 'whatsapp_candidate_view_v2'
      ? { data: { first_name: 'Rohan', threads: [{ id: THREAD, job_title: 'Inside Sales Associate', lane: 'lexy', state: 'invited', needs_team: false, messages: [{ id: 'm1', at: '2026-12-18T05:00:00Z', from: 'lexy', kind: 'template', code: 'lexy_invite', text: null, status: 'sent' }] }], lexy: { can_invite: false, code: 'invite_exists', application_link_id: LINK_MINE, job_title: 'Inside Sales Associate' } }, error: null }
      : { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
    const { store } = fakeStore();
    const r = await request(appAs(AS.interviewer, store)).get(`/api/candidates/${CAND_MINE}/whatsapp`);
    expect(r.status).toBe(200);
    expect(r.body.lexy).toEqual({ can_invite: false, code: 'invite_exists', application_link_id: LINK_MINE, job_title: 'Inside Sales Associate' });
    expect(r.body.threads[0].lane).toBe('lexy');
    expect(r.body.threads[0].messages[0].text).toContain('Hi Rohan, this is Lexy');
    let asked: string[] = [];
    db.rpc = (name) => {
      asked.push(name);
      return name === 'whatsapp_candidate_view'
        ? { data: { first_name: 'Rohan', threads: [] }, error: null }
        : { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
    };
    const old = await request(appAs(AS.viewer, store)).get(`/api/candidates/${CAND_MINE}/whatsapp`);
    expect(old.body).toEqual({ threads: [], lexy: null });
    expect(asked).toEqual(['whatsapp_candidate_view_v2', 'whatsapp_candidate_view']);
    asked = [];
    db.rpc = () => ({ data: null, error: { code: '57014', message: 'canceling statement' } });
    expect((await request(appAs(AS.viewer, store)).get(`/api/candidates/${CAND_MINE}/whatsapp`)).status).toBe(503);
  });

  it('a thrown store is a closed 503 that echoes nothing', async () => {
    const { store } = fakeStore({ answersWrite: () => { throw new Error(`boom ${PHONE}`); } });
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/answers').send({ bot: 'lexy', job_mapping_id: null, question: 'Q?', answer: 'A.' });
    expect([r.status, r.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });
});

describe('M053 leftovers (M054 PR): the "Call me now" overview and switch', () => {
  const tapOk = () => ({ status: 'ok', tap_on: true, tap_wait_minutes: 90, version: 7, today: { taps: 4, dialled_2min: 3, missed: 1, lapsed: 0 } });
  const ARMED = { WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' };

  it('the overview carries tap from the SQL read; template_ready when the template is set, armed or not', async () => {
    const { store } = fakeStore({ tapOverview: tapOk });
    const r = await request(appAs(AS.viewer, store)).get('/api/whatsapp/overview');
    expect(r.body.tap).toEqual({ on: true, wait_minutes: 90, version: 7, template_ready: false, today: { taps: 4, dialled_2min: 3, missed: 1, lapsed: 0 } });
    const armed = await request(appAs(AS.viewer, store, ARMED)).get('/api/whatsapp/overview');
    expect(armed.body.tap.template_ready).toBe(true);
    const noTemplate = await request(appAs(AS.viewer, store, { WHATSAPP_TAP_ENABLED: 'true' })).get('/api/whatsapp/overview');
    expect(noTemplate.body.tap.template_ready).toBe(false);
    // Not armed but the template is set: the hint "isn't set up yet" would be untrue (review minor 10).
    const unarmed = await request(appAs(AS.viewer, store, { WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' })).get('/api/whatsapp/overview');
    expect(unarmed.body.tap.template_ready).toBe(true);
  });

  it('tap is null when the store has no tap read, when 0230 is missing, or when the read fails', async () => {
    const { store } = fakeStore();
    expect((await request(appAs(AS.admin, store)).get('/api/whatsapp/overview')).body.tap).toBeNull();
    for (const status of ['not_deployed', 'db_error']) {
      const { store: s2 } = fakeStore({ tapOverview: () => ({ status }) });
      const r = await request(appAs(AS.admin, s2)).get('/api/whatsapp/overview');
      expect([r.status, r.body.tap], status).toEqual([200, null]);
    }
  });

  it('switching tap ON while the server setting is off answers 409 not_armed and changes nothing', async () => {
    const { store, calls } = fakeStore({ setTapSwitch: () => ({ status: 'ok', version: 8 }) });
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'tap', on: true, expected_version: 7 });
    expect([r.status, r.body]).toEqual([409, { error: 'refused', code: 'not_armed' }]);
    expect(calls.filter((c) => c[0] === 'setTapSwitch')).toEqual([]);
    // OFF is always allowed (the wait stays as stored).
    const off = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'tap', on: false, expected_version: 7 });
    expect([off.status, off.body]).toEqual([200, { status: 'ok', version: 8 }]);
    expect(calls.find((c) => c[0] === 'setTapSwitch')![1]).toEqual([false, null, 7, ADMIN, '2026-12-18T05:00:00.000Z']);
  });

  it('armed: ON with a wait goes to set_whatsapp_tap_switch; a version conflict is 409 with the version', async () => {
    const { store, calls } = fakeStore({ setTapSwitch: () => ({ status: 'ok', version: 8 }) });
    const r = await request(appAs(AS.admin, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'tap', on: true, wait_minutes: 30, expected_version: 7 });
    expect([r.status, r.body]).toEqual([200, { status: 'ok', version: 8 }]);
    expect(calls.find((c) => c[0] === 'setTapSwitch')![1]).toEqual([true, 30, 7, ADMIN, '2026-12-18T05:00:00.000Z']);
    expect(calls.some((c) => c[0] === 'setChristySwitch' || c[0] === 'setLexySwitch')).toBe(false);
    const { store: s2 } = fakeStore({ setTapSwitch: () => ({ status: 'version_conflict', version: 9 }) });
    const c = await request(appAs(AS.admin, s2, ARMED)).post('/api/whatsapp/switches').send({ switch: 'tap', on: true, expected_version: 7 });
    expect([c.status, c.body]).toEqual([409, { error: 'version_conflict', version: 9 }]);
  });

  it('the body is checked: wait 10 to 480 and only for tap; admin only; a store without the setter is 503', async () => {
    const { store, calls } = fakeStore({ setTapSwitch: () => ({ status: 'ok', version: 8 }) });
    const admin = appAs(AS.admin, store, ARMED);
    for (const b of [{ switch: 'tap', on: true, wait_minutes: 5, expected_version: 7 }, { switch: 'tap', on: true, wait_minutes: 481, expected_version: 7 },
      { switch: 'warm', on: true, wait_minutes: 30, expected_version: 7 }, { switch: 'tap', on: true, wait_minutes: 30.5, expected_version: 7 }]) {
      expect((await request(admin).post('/api/whatsapp/switches').send(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await request(appAs(AS.interviewer, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'tap', on: true, expected_version: 7 })).status).toBe(403);
    expect(calls).toEqual([]);
    const { store: bare } = fakeStore();
    const r = await request(appAs(AS.admin, bare, ARMED)).post('/api/whatsapp/switches').send({ switch: 'tap', on: true, expected_version: 7 });
    expect([r.status, r.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });
});

describe('M063: the "book a call time" overview and switch', () => {
  const ARMED = { WHATSAPP_BOOK_ENABLED: 'true' };

  it('the overview carries book from whatsapp_book_switch_state, armed from the env', async () => {
    const { store } = fakeStore({ bookSwitchState: () => ({ status: 'ok', book_on: true, version: 11 }) });
    const off = await request(appAs(AS.viewer, store)).get('/api/whatsapp/overview');
    expect(off.body.book).toEqual({ on: true, version: 11, armed: false });
    const armed = await request(appAs(AS.viewer, store, ARMED)).get('/api/whatsapp/overview');
    expect(armed.body.book).toEqual({ on: true, version: 11, armed: true });
  });

  it('book is null when the store has no read, when 0246 is missing, or when the read fails', async () => {
    const { store } = fakeStore();
    const r = await request(appAs(AS.admin, store, ARMED)).get('/api/whatsapp/overview');
    expect([r.status, r.body.book]).toEqual([200, null]);
    for (const status of ['not_deployed', 'db_error', 'control_missing']) {
      const { store: s2 } = fakeStore({ bookSwitchState: () => ({ status }) });
      const r2 = await request(appAs(AS.admin, s2, ARMED)).get('/api/whatsapp/overview');
      expect([r2.status, r2.body.book], status).toEqual([200, null]);
    }
  });

  it('switching book ON while the env arm is off answers 409 not_armed and writes nothing; OFF is allowed', async () => {
    const { store, calls } = fakeStore({ setBookSwitch: () => ({ status: 'ok', version: 12 }) });
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([409, { error: 'refused', code: 'not_armed' }]);
    expect(calls.filter((c) => c[0] === 'setBookSwitch')).toEqual([]);
    const off = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'book', on: false, expected_version: 11 });
    expect([off.status, off.body]).toEqual([200, { status: 'ok', version: 12 }]);
    expect(calls.find((c) => c[0] === 'setBookSwitch')![1]).toEqual([false, 11, ADMIN, '2026-12-18T05:00:00.000Z']);
  });

  it('armed: ON goes to set_whatsapp_book_switch (never the Christy or Lexy switch); conflict is 409 with the version', async () => {
    const { store, calls } = fakeStore({ setBookSwitch: () => ({ status: 'ok', version: 12 }) });
    const r = await request(appAs(AS.admin, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([200, { status: 'ok', version: 12 }]);
    expect(calls.find((c) => c[0] === 'setBookSwitch')![1]).toEqual([true, 11, ADMIN, '2026-12-18T05:00:00.000Z']);
    expect(calls.some((c) => c[0] === 'setChristySwitch' || c[0] === 'setLexySwitch' || c[0] === 'setTapSwitch')).toBe(false);
    const { store: s2 } = fakeStore({ setBookSwitch: () => ({ status: 'version_conflict', version: 13 }) });
    const c = await request(appAs(AS.admin, s2, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 });
    expect([c.status, c.body]).toEqual([409, { error: 'version_conflict', version: 13 }]);
    const { store: s3 } = fakeStore({ setBookSwitch: () => ({ status: 'not_deployed' }) });
    const d = await request(appAs(AS.admin, s3, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 });
    expect([d.status, d.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });

  it('the body is checked (no wait_minutes for book); admin only; a store without the setter is 503', async () => {
    const { store, calls } = fakeStore({ setBookSwitch: () => ({ status: 'ok', version: 12 }) });
    const admin = appAs(AS.admin, store, ARMED);
    for (const b of [{ switch: 'book', on: true, wait_minutes: 30, expected_version: 11 }, { switch: 'book', on: 'yes', expected_version: 11 },
      { switch: 'book', on: true }, { switch: 'book', on: true, expected_version: -1 }]) {
      expect((await request(admin).post('/api/whatsapp/switches').send(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await request(appAs(AS.interviewer, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 })).status).toBe(403);
    expect((await request(appAs(AS.viewer, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: false, expected_version: 11 })).status).toBe(403);
    expect(calls).toEqual([]);
    const { store: bare } = fakeStore();
    const r = await request(appAs(AS.admin, bare, ARMED)).post('/api/whatsapp/switches').send({ switch: 'book', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });
});

describe('M066: the "Natural chat" overview and switch', () => {
  const ARMED = { WHATSAPP_NATURAL_ENABLED: 'true' };

  it('the overview carries natural from whatsapp_natural_switch_state, armed from the env', async () => {
    const { store } = fakeStore({ naturalSwitchState: () => ({ status: 'ok', natural_on: true, version: 11 }) });
    const off = await request(appAs(AS.viewer, store)).get('/api/whatsapp/overview');
    expect(off.body.natural).toEqual({ on: true, version: 11, armed: false });
    const armed = await request(appAs(AS.viewer, store, ARMED)).get('/api/whatsapp/overview');
    expect(armed.body.natural).toEqual({ on: true, version: 11, armed: true });
  });

  it('natural is null when the store has no read, when 0260 is missing, or when the read fails', async () => {
    const { store } = fakeStore();
    const r = await request(appAs(AS.admin, store, ARMED)).get('/api/whatsapp/overview');
    expect([r.status, r.body.natural]).toEqual([200, null]);
    for (const status of ['not_deployed', 'db_error', 'control_missing']) {
      const { store: s2 } = fakeStore({ naturalSwitchState: () => ({ status }) });
      const r2 = await request(appAs(AS.admin, s2, ARMED)).get('/api/whatsapp/overview');
      expect([r2.status, r2.body.natural], status).toEqual([200, null]);
    }
  });

  it('switching natural ON while the env arm is off answers 409 not_armed and writes nothing; OFF is allowed', async () => {
    const { store, calls } = fakeStore({ setNaturalSwitch: () => ({ status: 'ok', version: 12 }) });
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([409, { error: 'refused', code: 'not_armed' }]);
    expect(calls.filter((c) => c[0] === 'setNaturalSwitch')).toEqual([]);
    const off = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send({ switch: 'natural', on: false, expected_version: 11 });
    expect([off.status, off.body]).toEqual([200, { status: 'ok', version: 12 }]);
    expect(calls.find((c) => c[0] === 'setNaturalSwitch')![1]).toEqual([false, 11, ADMIN, '2026-12-18T05:00:00.000Z']);
  });

  it('armed: ON goes to set_whatsapp_natural_switch (never the Christy or Lexy switch); conflict is 409 with the version', async () => {
    const { store, calls } = fakeStore({ setNaturalSwitch: () => ({ status: 'ok', version: 12 }) });
    const r = await request(appAs(AS.admin, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([200, { status: 'ok', version: 12 }]);
    expect(calls.find((c) => c[0] === 'setNaturalSwitch')![1]).toEqual([true, 11, ADMIN, '2026-12-18T05:00:00.000Z']);
    expect(calls.some((c) => c[0] === 'setChristySwitch' || c[0] === 'setLexySwitch' || c[0] === 'setTapSwitch')).toBe(false);
    const { store: s2 } = fakeStore({ setNaturalSwitch: () => ({ status: 'version_conflict', version: 13 }) });
    const c = await request(appAs(AS.admin, s2, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 });
    expect([c.status, c.body]).toEqual([409, { error: 'version_conflict', version: 13 }]);
    const { store: s3 } = fakeStore({ setNaturalSwitch: () => ({ status: 'not_deployed' }) });
    const d = await request(appAs(AS.admin, s3, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 });
    expect([d.status, d.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });

  it('N47: the "Hinglish replies" switch: its own store call, the same arm, and the overview says it only when the database does', async () => {
    const { store, calls } = fakeStore({ naturalSwitchState: () => ({ status: 'ok', natural_on: true, version: 11, natural_hinglish_on: false }), setNaturalHinglishSwitch: () => ({ status: 'ok', version: 12 }) });
    expect((await request(appAs(AS.admin, store, ARMED)).get('/api/whatsapp/overview')).body.natural).toEqual({ on: true, version: 11, armed: true, hinglish: false });
    const body = { switch: 'natural_hinglish', on: true, expected_version: 11 };
    const no = await request(appAs(AS.admin, store)).post('/api/whatsapp/switches').send(body);
    expect([no.status, no.body.code]).toEqual([409, 'not_armed']);
    expect(calls.some((c) => c[0] === 'setNaturalHinglishSwitch')).toBe(false);
    expect((await request(appAs(AS.interviewer, store, ARMED)).post('/api/whatsapp/switches').send(body)).status).toBe(403);
    expect((await request(appAs(AS.admin, store, ARMED)).post('/api/whatsapp/switches').send(body)).body).toEqual({ status: 'ok', version: 12 });
    expect(calls.find((c) => c[0] === 'setNaturalHinglishSwitch')![1]).toEqual([true, 11, ADMIN, '2026-12-18T05:00:00.000Z']);
    expect(calls.some((c) => c[0] === 'setNaturalSwitch')).toBe(false);
    const { store: bare } = fakeStore({});
    expect((await request(appAs(AS.admin, bare, ARMED)).post('/api/whatsapp/switches').send(body)).status).toBe(503);
  });

  it('the body is checked (no wait_minutes for natural); admin only; a store without the setter is 503', async () => {
    const { store, calls } = fakeStore({ setNaturalSwitch: () => ({ status: 'ok', version: 12 }) });
    const admin = appAs(AS.admin, store, ARMED);
    for (const b of [{ switch: 'natural', on: true, wait_minutes: 30, expected_version: 11 }, { switch: 'natural', on: 'yes', expected_version: 11 },
      { switch: 'natural', on: true }, { switch: 'natural', on: true, expected_version: -1 }]) {
      expect((await request(admin).post('/api/whatsapp/switches').send(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await request(appAs(AS.interviewer, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 })).status).toBe(403);
    expect((await request(appAs(AS.viewer, store, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: false, expected_version: 11 })).status).toBe(403);
    expect(calls).toEqual([]);
    const { store: bare } = fakeStore();
    const r = await request(appAs(AS.admin, bare, ARMED)).post('/api/whatsapp/switches').send({ switch: 'natural', on: true, expected_version: 11 });
    expect([r.status, r.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
  });

  it('N8: a conversation asks for the voices only while armed, and shows the words that were sent', async () => {
    const ours = '6f1d2c3b-0000-4000-8000-00000000000a';
    const view = () => ({
      status: 'ok', thread: { id: THREAD, bot: 'christy' }, invite: null,
      messages: [{ id: ours, at: '2026-12-10T05:05:00Z', from: 'christy', kind: 'reply', code: 'fallback', text: null, status: 'sent' }],
    });
    const { store, calls } = fakeStore({ conversationView: view, naturalVoices: () => ({ [ours]: 'en' }) });
    const off = await request(appAs(AS.admin, store)).get(`/api/whatsapp/conversations/${THREAD}`);
    expect(calls.some((c) => c[0] === 'naturalVoices')).toBe(false);
    const on = await request(appAs(AS.admin, store, ARMED)).get(`/api/whatsapp/conversations/${THREAD}`);
    expect(calls.find((c) => c[0] === 'naturalVoices')![1]).toEqual([[ours]]);
    expect(off.body.messages[0].text).toContain('I can only read the buttons');
    expect(on.body.messages[0].text).toContain("Sorry, I didn't get that. Could you say it in another way?");
  });
});

describe('M066 release B: the "Everyday times" part (N47)', () => {
  const ARMED = { WHATSAPP_NATURAL_ENABLED: 'true' };

  it('the overview carries it only when the database answers it', async () => {
    const { store } = fakeStore({ naturalSwitchState: () => ({ status: 'ok', natural_on: true, version: 11, times_on: false }) });
    expect((await request(appAs(AS.viewer, store, ARMED)).get('/api/whatsapp/overview')).body.natural).toEqual({ on: true, version: 11, armed: true, times: false });
  });

  it('turns on only while armed, off always, admins only, and passes a conflict and a missing 0261 on', async () => {
    const send = (as: typeof AS.admin, s: ReturnType<typeof fakeStore>['store'], on: boolean, env?: Record<string, string>) =>
      request(appAs(as, s, env)).post('/api/whatsapp/switches').send({ switch: 'natural_times', on, expected_version: 11 });
    const { store, calls } = fakeStore({ setNaturalPart: () => ({ status: 'ok', version: 12 }) });
    const no = await send(AS.admin, store, true);
    expect([no.status, no.body.code]).toEqual([409, 'not_armed']);
    expect(calls.filter((c) => c[0] === 'setNaturalPart')).toEqual([]);
    expect((await send(AS.admin, store, false)).body).toEqual({ status: 'ok', version: 12 });
    expect((await send(AS.admin, store, true, ARMED)).body).toEqual({ status: 'ok', version: 12 });
    expect(calls.filter((c) => c[0] === 'setNaturalPart').map((c) => c[1])).toEqual([
      ['times', false, 11, ADMIN, '2026-12-18T05:00:00.000Z'], ['times', true, 11, ADMIN, '2026-12-18T05:00:00.000Z']]);
    expect((await send(AS.viewer, store, false, ARMED)).status).toBe(403);
    const conflict = await send(AS.admin, fakeStore({ setNaturalPart: () => ({ status: 'version_conflict', version: 13 }) }).store, true, ARMED);
    expect([conflict.status, conflict.body]).toEqual([409, { error: 'version_conflict', version: 13 }]);
    expect((await send(AS.admin, fakeStore({ setNaturalPart: () => ({ status: 'not_deployed' }) }).store, true, ARMED)).status).toBe(503);
    expect((await send(AS.admin, fakeStore().store, true, ARMED)).status).toBe(503);
  });
});
