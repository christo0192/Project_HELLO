/**
 * M054: the TA reply API (routes/whatsapp-staff-reply.ts) behind the real gates of app.ts in their
 * order (sharedViewerGate, viewerReadOnly, then the route's requireRole), with a recording fake store.
 * The SQL rules are proven by app/supabase/tests/whatsapp_staff_reply_assert.sql and the whole path by
 * whatsapp-staff-reply-e2e.test.ts. All people, numbers and ids are invented.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: () => { throw new Error('no table reads here'); }, rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }) },
  RESUME_BUCKET: 'resumes_v2',
}));

const { createWhatsappStaffReplyRouter } = await import('../routes/whatsapp-staff-reply.js');
const { sharedViewerGate } = await import('../lib/shared-viewer-routes.js');
const { viewerReadOnly } = await import('../lib/rbac.js');
const { loadWhatsappConfig } = await import('../integrations/whatsapp/config.js');
type Store = import('../integrations/whatsapp/staff-reply-store.js').StaffReplyStore;

const ADMIN = '0c000000-0000-4000-8000-0000000000a1';
const INTERVIEWER = '0c000000-0000-4000-8000-0000000000b1';
const VIEWER = '0c000000-0000-4000-8000-0000000000c1';
const THREAD = '0c000000-0000-4000-8000-000000000f01';
const MSG = '0c000000-0000-4000-8000-000000000f02';
const KEY = '0c000000-0000-4000-8000-000000000f03';
const SEEN = '2026-12-22T05:00:00.123456+00:00';
const BOOK = 'https://hiku.example.test/book';
const NOW = new Date('2026-12-22T05:10:00Z');
const SECRET_TEXT = 'Hi Meera, call me back please';
const CONNECTED = { WHATSAPP_ACCESS_TOKEN: 'token-invented', WHATSAPP_PHONE_NUMBER_ID: '1234500009' };

type Who = { role: 'admin' | 'interviewer' | 'viewer'; id: string; shared?: boolean } | null;
const AS = {
  admin: { role: 'admin', id: ADMIN } as Who,
  interviewer: { role: 'interviewer', id: INTERVIEWER } as Who,
  viewer: { role: 'viewer', id: VIEWER } as Who,
  shared: { role: 'viewer', id: VIEWER, shared: true } as Who,
};

const okCheck = {
  status: 'ok', can_reply: true, code: null, on: true, window_open_until: '2026-12-23T04:58:00+00:00',
  last_inbound_at: '2026-12-22T05:00:00+00:00', quiet_until: null, bot: 'christy',
};

function fakeStore(over: Partial<Record<keyof Store, (...a: never[]) => unknown>> = {}) {
  const calls: [string, unknown[]][] = [];
  const answers: Record<keyof Store, (...a: never[]) => unknown> = {
    check: () => okCheck,
    send: () => ({ status: 'ok', message_id: MSG, duplicate: false, quiet_until: '2026-12-23T05:10:00+00:00' }),
    handback: () => ({ status: 'ok', changed: true }),
    settings: () => ({ status: 'ok', on: true, version: 7 }),
    setSwitch: () => ({ status: 'ok', version: 8 }),
    ...over,
  };
  const store = {} as Record<string, unknown>;
  for (const [k, fn] of Object.entries(answers)) {
    store[k] = vi.fn(async (...a: unknown[]) => { calls.push([k, a]); return (fn as (...x: unknown[]) => unknown)(...a); });
  }
  return { store: store as unknown as Store, calls };
}

function appAs(who: Who, s: Store, opts: { env?: NodeJS.ProcessEnv; publicOn?: boolean; logs?: string[] } = {}) {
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
  app.use('/api/whatsapp', createWhatsappStaffReplyRouter({
    store: () => s,
    config: () => loadWhatsappConfig(opts.env ?? CONNECTED),
    booking: () => (opts.publicOn === false
      ? { publicOn: false, bookUrl: null, requireR1Stage: false }
      : { publicOn: true, bookUrl: BOOK, requireR1Stage: false }),
    clock: () => NOW,
    log: (event, fields) => { opts.logs?.push(JSON.stringify([event, fields])); },
  }));
  return app;
}

const reply = (app: express.Express, b: Record<string, unknown> = {}) =>
  request(app).post(`/api/whatsapp/conversations/${THREAD}/reply`).send({ text: 'Hello from the team', client_key: KEY, seen_until: SEEN, ...b });

describe('who may do what', () => {
  it('signed out: 401 before anything is read', async () => {
    const { store, calls } = fakeStore();
    expect((await reply(appAs(null, store))).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('a shared view-only visitor gets the uniform 403 on every route, reads included', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.shared, store);
    for (const p of [`/api/whatsapp/conversations/${THREAD}/reply-state`, '/api/whatsapp/staff-reply/settings']) {
      const r = await request(app).get(p);
      expect(r.status, p).toBe(403);
    }
    expect((await reply(app)).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('a viewer reads the state (may_send false, can_reply false) and cannot reply, hand back or switch', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.viewer, store);
    const st = await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ may_send: false, can_reply: false, code: null, switch_on: true });
    expect((await reply(app)).status).toBe(403);
    expect((await request(app).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({})).status).toBe(403);
    expect((await request(app).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: 7 })).status).toBe(403);
    expect(calls.map((c) => c[0])).toEqual(['check']);
    // A viewer's read is not scoped to an owner (the conversation read's rule).
    expect(calls[0]![1]).toEqual([THREAD, null, NOW.toISOString()]);
  });

  it('an interviewer gets 403 from every route: only the WhatsApp page calls them, and it is hidden from interviewers (M056)', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.interviewer, store);
    const refused = { error: { type: 'authorization_error', message: 'Insufficient permissions' } };
    for (const r of [
      await reply(app),
      await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`),
      await request(app).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({}),
      await request(app).get('/api/whatsapp/staff-reply/settings'),
      await request(app).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: 7 }),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body).toEqual(refused);
    }
    expect(calls).toEqual([]);
  });

  it('a chat the database does not find answers 404 not_found on all three', async () => {
    const { store, calls } = fakeStore({ send: () => ({ status: 'not_found' }), check: () => ({ status: 'not_found' }), handback: () => ({ status: 'not_found' }) });
    const app = appAs(AS.admin, store);
    const r = await reply(app);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'not_found' });
    expect((await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`)).status).toBe(404);
    expect((await request(app).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({})).status).toBe(404);
    expect(calls.find((c) => c[0] === 'handback')![1]).toEqual([THREAD, ADMIN, null, NOW.toISOString()]);
  });

  it('an admin replies with no owner scope; the text, key, seen time and booking URL go to SQL as given', async () => {
    const { store, calls } = fakeStore();
    const r = await reply(appAs(AS.admin, store), { text: `  Book here: ${BOOK}  ` });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok', message_id: MSG, duplicate: false, quiet_until: '2026-12-23T05:10:00+00:00' });
    expect(calls.map((c) => c[0])).toEqual(['settings', 'send']);
    expect(calls[1]![1][0]).toEqual({
      threadId: THREAD, actorId: ADMIN, ownerId: null, text: `  Book here: ${BOOK}  `, allowedUrl: BOOK, clientKey: KEY,
      seenUntil: SEEN, now: NOW.toISOString(),
    });
  });

  it('only an admin turns the switch', async () => {
    const { store } = fakeStore();
    expect((await request(appAs(AS.interviewer, store)).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: 7 })).status).toBe(403);
    const r = await request(appAs(AS.admin, store)).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: 7 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok', version: 8 });
  });
});

describe('the switch is off, or WhatsApp is not connected', () => {
  it('switch off: 403 refused off and the write is never called', async () => {
    const { store, calls } = fakeStore({ settings: () => ({ status: 'ok', on: false, version: 7 }), check: () => ({ ...okCheck, can_reply: false, code: 'off', on: false }) });
    const app = appAs(AS.admin, store);
    const r = await reply(app);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'refused', code: 'off' });
    expect(calls.map((c) => c[0])).toEqual(['settings']);
    // Switched off between the read and the write: the SQL's own `off` is the same answer.
    const { store: raced } = fakeStore({ send: () => ({ status: 'off' }) });
    expect((await reply(appAs(AS.admin, raced))).body).toEqual({ error: 'refused', code: 'off' });
    const st = await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect(st.body).toMatchObject({ can_reply: false, code: 'off', switch_on: false, may_send: true });
  });

  it('not connected: 409 not_connected and the write is never called; with the switch off, `off` comes first', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store, { env: {} });
    const r = await reply(app);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'refused', code: 'not_connected' });
    expect(calls.map((c) => c[0])).toEqual(['settings']);
    const st = await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect(st.body).toMatchObject({ can_reply: false, code: 'not_connected' });
    const { store: off } = fakeStore({ settings: () => ({ status: 'ok', on: false, version: 7 }), check: () => ({ ...okCheck, can_reply: false, code: 'off', on: false }) });
    const offApp = appAs(AS.admin, off, { env: {} });
    expect((await reply(offApp)).body).toEqual({ error: 'refused', code: 'off' });
    expect((await request(offApp).get(`/api/whatsapp/conversations/${THREAD}/reply-state`)).body).toMatchObject({ can_reply: false, code: 'off' });
  });

  it('a text problem is 422 after the switch and connection checks, before the write', async () => {
    const { store, calls } = fakeStore();
    const r = await reply(appAs(AS.admin, store), { text: 'See example.com' });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: 'refused', code: 'link_not_allowed' });
    expect(calls.map((c) => c[0])).toEqual(['settings']);
  });

  it('a switch read that fails is 503; before 0231 the switch reads off (403)', async () => {
    const { store: broken } = fakeStore({ settings: () => ({ status: 'db_error' }) });
    expect((await reply(appAs(AS.admin, broken))).status).toBe(503);
    const { store: old, calls } = fakeStore({ settings: () => ({ status: 'not_deployed' }) });
    expect((await reply(appAs(AS.admin, old))).body).toEqual({ error: 'refused', code: 'off' });
    expect(calls.map((c) => c[0])).toEqual(['settings']);
  });
});

describe('the body and the text', () => {
  it('a bad body is 400 without calling SQL: bad id, extra key, no key, bad seen time, a number as text', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    expect((await request(app).post('/api/whatsapp/conversations/not-a-uuid/reply').send({ text: 'x', client_key: KEY, seen_until: SEEN })).status).toBe(400);
    expect((await reply(app, { extra: 1 })).status).toBe(400);
    expect((await reply(app, { client_key: 'nope' })).status).toBe(400);
    expect((await reply(app, { seen_until: 'yesterday' })).status).toBe(400);
    expect((await reply(app, { text: 42 })).status).toBe(400);
    expect((await reply(app, { text: 'a'.repeat(4001) })).status).toBe(400);
    expect((await request(app).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({ x: 1 })).status).toBe(400);
    expect((await request(app).post('/api/whatsapp/staff-reply/switch').send({ on: 'yes', expected_version: 7 })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('each text problem is 422 with its code, and the input is never echoed', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    const cases: [string, string][] = [
      ['   ', 'empty'],
      ['a'.repeat(1001), 'too_long'],
      [`Hi${String.fromCharCode(7)}`, 'bad_characters'],
      ['See https://x.y', 'link_not_allowed'],
      ['Mail priya@example.test', 'contact_in_text'],
      ['Call 98765  43210', 'contact_in_text'],
      ['Call ９８７６５４３２１０', 'contact_in_text'],
      ['Book: https://hiku.example.test/booking', 'link_not_allowed'],
    ];
    for (const [text, code] of cases) {
      const r = await reply(app, { text });
      expect([r.status, r.body], text).toEqual([422, { error: 'refused', code }]);
      expect(JSON.stringify(r.body)).not.toContain(text.trim().slice(0, 8) || '\u0000');
    }
    expect(calls.filter((c) => c[0] === 'send')).toEqual([]);
  });

  it('1000 emoji (2000 UTF-16 units) pass the API; 1001 do not', async () => {
    const { store, calls } = fakeStore();
    const app = appAs(AS.admin, store);
    expect((await reply(app, { text: '😀'.repeat(1000) })).status).toBe(200);
    expect((await reply(app, { text: '😀'.repeat(1001) })).body).toEqual({ error: 'refused', code: 'too_long' });
    expect(calls.filter((c) => c[0] === 'send')).toHaveLength(1);
  });

  it('the booking URL is allowed only while /book is open', async () => {
    const { store } = fakeStore();
    expect((await reply(appAs(AS.admin, store), { text: `Book here: ${BOOK}` })).status).toBe(200);
    const closed = await reply(appAs(AS.admin, store, { publicOn: false }), { text: `Book here: ${BOOK}` });
    expect(closed.body).toEqual({ error: 'refused', code: 'link_not_allowed' });
  });
});

describe('every SQL answer has its HTTP answer', () => {
  const table: [string, number, Record<string, unknown>][] = [
    ['window_closed', 409, { error: 'refused', code: 'window_closed' }],
    ['opted_out', 409, { error: 'refused', code: 'opted_out' }],
    ['number_changed', 409, { error: 'refused', code: 'number_changed' }],
    ['paused', 409, { error: 'refused', code: 'paused' }],
    ['dsar_hold', 409, { error: 'refused', code: 'dsar_hold' }],
    ['bot_replying', 409, { error: 'refused', code: 'bot_replying' }],
    ['stale_view', 409, { error: 'refused', code: 'stale_view' }],
    ['off', 403, { error: 'refused', code: 'off' }],
    ['empty', 422, { error: 'refused', code: 'empty' }],
    ['too_long', 422, { error: 'refused', code: 'too_long' }],
    ['bad_characters', 422, { error: 'refused', code: 'bad_characters' }],
    ['link_not_allowed', 422, { error: 'refused', code: 'link_not_allowed' }],
    ['contact_in_text', 422, { error: 'refused', code: 'contact_in_text' }],
    ['rate_limited_thread', 429, { error: 'refused', code: 'rate_limited_thread' }],
    ['rate_limited_you', 429, { error: 'refused', code: 'rate_limited_you' }],
    ['not_found', 404, { error: 'not_found' }],
    ['invalid_request', 400, { error: 'invalid_request' }],
    ['not_deployed', 503, { error: 'whatsapp_write_error' }],
    ['db_error', 503, { error: 'whatsapp_write_error' }],
    ['something_new', 503, { error: 'whatsapp_write_error' }],
  ];
  for (const [status, http, out] of table) {
    it(`${status} -> ${http}`, async () => {
      const { store } = fakeStore({ send: () => ({ status }) });
      const r = await reply(appAs(AS.admin, store));
      expect([r.status, r.body]).toEqual([http, out]);
    });
  }

  it('a double click: the duplicate answers 200 with the first message id', async () => {
    const { store } = fakeStore({ send: () => ({ status: 'ok', duplicate: true, message_id: MSG, quiet_until: null }) });
    const r = await reply(appAs(AS.admin, store));
    expect(r.body).toEqual({ status: 'ok', message_id: MSG, duplicate: true, quiet_until: null });
  });

  it('a store that throws is a closed 503, a read 503 is whatsapp_read_error', async () => {
    const { store } = fakeStore({ send: () => { throw new Error(SECRET_TEXT); }, check: () => ({ status: 'db_error' }) });
    const app = appAs(AS.admin, store);
    const r = await reply(app);
    expect([r.status, r.body]).toEqual([503, { error: 'whatsapp_write_error' }]);
    const st = await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect([st.status, st.body]).toEqual([503, { error: 'whatsapp_read_error' }]);
  });
});

describe('reply state, hand back, settings, switch', () => {
  it('the state carries the window, the quiet and the bot; an unknown SQL code is dropped', async () => {
    const { store } = fakeStore({ check: () => ({ ...okCheck, can_reply: false, code: 'window_closed', quiet_until: '2026-12-23T05:00:00+00:00', bot: 'lexy' }) });
    const st = await request(appAs(AS.admin, store)).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect(st.body).toEqual({
      can_reply: false, code: 'window_closed', may_send: true, switch_on: true, bot: 'lexy',
      last_inbound_at: okCheck.last_inbound_at, window_open_until: okCheck.window_open_until,
      quiet_until: '2026-12-23T05:00:00+00:00', bot_quiet: true,
    });
    const { store: odd } = fakeStore({ check: () => ({ ...okCheck, can_reply: true, code: 'made_up' }) });
    const r = await request(appAs(AS.admin, odd)).get(`/api/whatsapp/conversations/${THREAD}/reply-state`);
    expect(r.body).toMatchObject({ can_reply: true, code: null });
    expect((await request(appAs(AS.admin, odd)).get('/api/whatsapp/conversations/bad/reply-state')).status).toBe(400);
  });

  it('F9: before 0231 the state is 404 and the settings read off', async () => {
    const { store } = fakeStore({ check: () => ({ status: 'not_deployed' }), settings: () => ({ status: 'not_deployed' }) });
    const app = appAs(AS.viewer, store);
    expect((await request(app).get(`/api/whatsapp/conversations/${THREAD}/reply-state`)).status).toBe(404);
    expect((await request(app).get('/api/whatsapp/staff-reply/settings')).body).toEqual({ on: false, version: 0, can_send: true });
  });

  it('hand back answers changed; settings and switch answer their shapes; a version conflict is 409 with the version', async () => {
    const { store } = fakeStore({ setSwitch: () => ({ status: 'version_conflict', version: 9 }), handback: () => ({ status: 'ok', changed: false }) });
    const app = appAs(AS.admin, store);
    expect((await request(app).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({})).body).toEqual({ status: 'ok', changed: false });
    expect((await request(app).get('/api/whatsapp/staff-reply/settings')).body).toEqual({ on: true, version: 7, can_send: true });
    const sw = await request(app).post('/api/whatsapp/staff-reply/switch').send({ on: false, expected_version: 7 });
    expect([sw.status, sw.body]).toEqual([409, { error: 'version_conflict', version: 9 }]);
    const { store: missing } = fakeStore({ setSwitch: () => ({ status: 'control_missing' }), handback: () => ({ status: 'db_error' }) });
    const app2 = appAs(AS.admin, missing);
    expect((await request(app2).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: 7 })).status).toBe(503);
    expect((await request(app2).post(`/api/whatsapp/conversations/${THREAD}/handback`).send({})).status).toBe(503);
  });
});

describe('logs carry codes only', () => {
  it('never the text, a name, a number, an email or an id', async () => {
    const logs: string[] = [];
    for (const status of ['ok', 'window_closed', 'stale_view', 'rate_limited_you', 'db_error']) {
      const { store } = fakeStore({ send: () => (status === 'ok' ? { status, message_id: MSG, duplicate: false } : { status }) });
      await reply(appAs(AS.admin, store, { logs }), { text: SECRET_TEXT });
    }
    const { store } = fakeStore();
    await reply(appAs(AS.admin, store, { logs }), { text: 'Call 9876543210 or meera@example.test' });
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThanOrEqual(6);
    for (const secret of ['Meera', 'call me back', '9876543210', 'example.test', THREAD, MSG, KEY, ADMIN, SEEN]) {
      expect(all, secret).not.toContain(secret);
    }
    expect(logs).toContain(JSON.stringify(['whatsapp_staff_reply', { outcome: 'queued' }]));
    expect(logs).toContain(JSON.stringify(['whatsapp_staff_reply', { code: 'stale_view' }]));
    expect(logs).toContain(JSON.stringify(['whatsapp_staff_reply', { code: 'write_error' }]));
    expect(logs).toContain(JSON.stringify(['whatsapp_staff_reply', { code: 'contact_in_text' }]));
  });
});

describe('the real app mounts the router behind sign-in', () => {
  it('signed out: 401 on every new route', async () => {
    const { createApp } = await import('../app.js');
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173' });
    for (const [m, p] of [
      ['get', `/api/whatsapp/conversations/${THREAD}/reply-state`], ['post', `/api/whatsapp/conversations/${THREAD}/reply`],
      ['post', `/api/whatsapp/conversations/${THREAD}/handback`], ['get', '/api/whatsapp/staff-reply/settings'],
      ['post', '/api/whatsapp/staff-reply/switch'],
    ] as const) {
      const r = await request(app)[m](p).send({});
      expect([r.status, r.body?.error?.type], p).toEqual([401, 'authentication_error']);
    }
  }, 180_000);
});
