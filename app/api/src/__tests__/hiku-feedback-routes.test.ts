/**
 * Ask Hiku reply feedback (routes under /api/hiku): the thumbs up / down on a Hiku reply and the admin read
 * of them. The owner sets, replaces and clears a rating on their own chat's Hiku text replies; a stranger,
 * a hidden chat, a user's own message, a card or a notice and a missing message all answer the same 404;
 * the chat read carries the user's ratings; the admin list shows the question and the reply, filters, pages
 * and counts days, and is 404 to everyone else. In-memory stores and the scripted driver: no model, no
 * database, no network.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink, type AuditEntry } from '../lib/audit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuFeedbackStore } from '../lib/hiku/feedback-store.js';
import { MemoryHikuMineStore } from '../lib/hiku/mine/store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';

vi.mock('../lib/supabase.js', () => {
  const chain = (): unknown => {
    const value = { data: [], error: null, count: 0 };
    const fn: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'not', 'or', 'order', 'limit', 'range', 'maybeSingle', 'single', 'insert', 'update', 'upsert', 'contains', 'filter', 'match']) {
      fn[m] = () => fn;
    }
    fn.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
    return fn;
  };
  return {
    supabase: { from: vi.fn(() => chain()), rpc: vi.fn(async () => ({ data: null, error: null })), auth: { getUser: vi.fn() }, storage: { from: vi.fn() } },
    RESUME_BUCKET: 'resumes_v2',
  };
});

const AT = String.fromCharCode(64);
const JWT_HEAD = ['hiku', 'route', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VIEW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-out`]: { id: OUT_ID, email: `out${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-view`]: { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
};
const T = { admin: `${JWT_HEAD}-admin`, int: `${JWT_HEAD}-int`, out: `${JWT_HEAD}-out`, view: `${JWT_HEAD}-view` };

const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

interface Built {
  app: express.Express;
  rt: HikuRuntimeHandle;
  mem: MemoryHikuStore;
  feedback: MemoryHikuFeedbackStore;
  mine: MemoryHikuMineStore;
}

const runtimes: HikuRuntimeHandle[] = [];
let clockMs = Date.parse('2026-12-23T08:00:00.000Z');
let audits: AuditEntry[] = [];

function build(env: Record<string, string> = {}): Built {
  const mem = new MemoryHikuStore(() => clockMs);
  const feedback = new MemoryHikuFeedbackStore(mem);
  const mine = new MemoryHikuMineStore((id) => mem.conversations.get(id)?.ownerId ?? null);
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${VIEW_ID}`, ...env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeFeedbackStore: () => feedback,
    makeMineStore: () => mine,
    makeDriver: () => new ScriptedDriver([]),
    fetchImpl: (async () => Response.json({ error: 'no' }, { status: 404 })) as unknown as typeof fetch,
    port: 1,
    machineId: 'test-machine',
    clock: () => clockMs,
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  // createApp wires the database sink: capture the entries here instead.
  setAuditSink((e) => { audits.push(e); });
  return { app, rt, mem, feedback, mine };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const rate = (app: express.Express, token: string, chat: string, message: string, body?: Record<string, unknown>) =>
  as(request(app).put(`/api/hiku/conversations/${chat}/messages/${message}/rating`), token).send(body ?? { rating: 'up' });
const unrate = (app: express.Express, token: string, chat: string, message: string) =>
  as(request(app).delete(`/api/hiku/conversations/${chat}/messages/${message}/rating`), token);
const ratingsRead = (app: express.Express, token: string, query = '') => as(request(app).get(`/api/hiku/feedback/ratings${query}`), token);

/** A chat owned by `ownerId` with one question and one Hiku answer, plus some other kinds of messages. */
async function exchange(b: Built, ownerId: string, question = 'How many applied?', answer = 'Forty-two people applied.') {
  const chat = b.mem.addConversation({ ownerId, title: 'Applied this week' });
  const q = await b.mem.appendMessage({ conversationId: chat.id, author: 'user', kind: 'text', body: question, clientMessageId: crypto.randomUUID() });
  const a = await b.mem.appendMessage({ conversationId: chat.id, author: 'hiku', kind: 'text', body: answer });
  return { chat: chat.id, q: q.messageId, a: a.messageId, aSeq: a.seq };
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  audits = [];
  setAuditSink((e) => { audits.push(e); });
  clockMs = Date.parse('2026-12-23T08:00:00.000Z');
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

describe('setting and clearing my rating', () => {
  it('stores a rating, replaces it with the other one, and clears it; one row throughout', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const up = await rate(b.app, T.admin, x.chat, x.a, { rating: 'up' });
    expect(up.status).toBe(200);
    expect(up.body.rating).toMatchObject({ value: 'up', note: null });
    const down = await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: '  It said   Bengaluru,\nI asked Pune  ' });
    expect(down.body.rating).toMatchObject({ value: 'down', note: 'It said Bengaluru, I asked Pune' });
    expect(b.feedback.ratings.size).toBe(1);
    const cleared = await unrate(b.app, T.admin, x.chat, x.a);
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ rating: null });
    expect(b.feedback.ratings.size).toBe(0);
    // Clearing again is the same end state.
    expect((await unrate(b.app, T.admin, x.chat, x.a)).body).toEqual({ rating: null });
  });

  it('keeps the note when "not helpful" is sent again without one, drops it when the rating changes, clears it on null', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'Wrong job' });
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down' })).body.rating.note).toBe('Wrong job');
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'up' })).body.rating.note).toBeNull();
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down' })).body.rating.note).toBeNull();
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'Again' });
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: null })).body.rating.note).toBeNull();
    // A blank note is no note.
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: '   ' })).body.rating.note).toBeNull();
  });

  it('records the turn, the model it reported, the engine and the My Hiku agent in use', async () => {
    const b = build({ HIKU_ENGINE: 'continuous', HIKU_USER_AGENTS_ENABLED: 'true' });
    const x = await exchange(b, ADMIN_ID);
    const turnId = crypto.randomUUID();
    b.mem.turns.set(turnId, { id: turnId, conversationId: x.chat, userId: ADMIN_ID, state: 'done', modelReported: 'claude-opus-5-5' } as never);
    const list = b.mem.messages.get(x.chat)!;
    list[list.length - 1].turnId = turnId;
    const agent = await b.mine.insertAgent(ADMIN_ID, {
      name: 'Pune screener', icon: 'spark', colour: 'terracotta', description: '', instructions: 'Only talk about Pune.', inputs: [],
      answerStyle: 'short', areas: { candidates: true, agents: true, calling: true, ashby: true, reports: true, actions: false }, starter: '',
    });
    expect(typeof agent).toBe('object');
    expect(await b.mine.setChatAgent(ADMIN_ID, x.chat, (agent as { id: string }).id)).toBe('ok');
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'No' });
    const stored = [...b.feedback.ratings.values()][0];
    expect(stored).toMatchObject({ userId: ADMIN_ID, conversationId: x.chat, messageId: x.a, messageSeq: x.aSeq, turnId, modelReported: 'claude-opus-5-5', engine: 'continuous' });
    expect(stored).toMatchObject({ agentId: (agent as { id: string }).id, agentName: 'Pune screener' });
  });

  it('a lookup that fails does not stop the rating being stored', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const turnId = crypto.randomUUID();
    b.mem.turns.set(turnId, { id: turnId, conversationId: x.chat, userId: ADMIN_ID, state: 'done' } as never);
    b.mem.messages.get(x.chat)![1].turnId = turnId;
    b.feedback.failOn.add('turn_read');
    expect((await rate(b.app, T.admin, x.chat, x.a)).status).toBe(200);
    expect([...b.feedback.ratings.values()][0].modelReported).toBeNull();
  });

  it('refuses a body that is not exactly a rating and an optional note', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    for (const body of [{}, { rating: 'maybe' }, { rating: 'up', extra: 1 }, { rating: 'up', note: 'x' }, { rating: 'down', note: 'y'.repeat(501) }, { rating: 'down', note: 'a\u0000b' }, { rating: 'down', note: 12 }, { rating: 5 }]) {
      const res = await rate(b.app, T.admin, x.chat, x.a, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ error: { code: 'invalid_request' } });
    }
    expect(b.feedback.ratings.size).toBe(0);
    // 500 characters is the most; control characters inside are turned into spaces, not refused.
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'y'.repeat(500) })).status).toBe(200);
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'a\tb' + String.fromCharCode(0x200b) + 'c' })).body.rating.note).toBe('a b' + String.fromCharCode(0x200b) + 'c');
    // Emoji count as one character each.
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: '\u{1F600}'.repeat(500) })).status).toBe(200);
  });

  it('survives two quick presses at once: the end state is one of the two asked for, never two rows', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const results = await Promise.all([
      rate(b.app, T.admin, x.chat, x.a, { rating: 'up' }),
      rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'No' }),
      unrate(b.app, T.admin, x.chat, x.a),
      rate(b.app, T.admin, x.chat, x.a, { rating: 'up' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(b.feedback.ratings.size).toBeLessThanOrEqual(1);
  });
});

describe('what a rating can be put on', () => {
  it('answers the same 404 for a stranger, a hidden chat, a user\'s own message, a notice, a card, a missing message and bad ids', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const notice = (await b.mem.appendMessage({ conversationId: x.chat, author: 'hiku', kind: 'notice', body: 'Heads up' })).messageId;
    const card = (await b.mem.appendMessage({ conversationId: x.chat, author: 'hiku', kind: 'card', body: 'Card', card: { type: 'confirm' } })).messageId;
    const system = (await b.mem.appendMessage({ conversationId: x.chat, author: 'system', kind: 'text', body: 'Sys' })).messageId;
    const other = await exchange(b, INT_ID);
    const unknown = crypto.randomUUID();
    const cases: Array<[string, string, string]> = [
      ['stranger', T.int, `${x.chat}/messages/${x.a}`],
      ['no such chat', T.admin, `${unknown}/messages/${x.a}`],
      ['message of another chat', T.admin, `${x.chat}/messages/${other.a}`],
      ['own message', T.admin, `${x.chat}/messages/${x.q}`],
      ['notice', T.admin, `${x.chat}/messages/${notice}`],
      ['card', T.admin, `${x.chat}/messages/${card}`],
      ['system', T.admin, `${x.chat}/messages/${system}`],
      ['unknown message', T.admin, `${x.chat}/messages/${unknown}`],
      ['bad chat id', T.admin, `not-a-uuid/messages/${x.a}`],
      ['bad message id', T.admin, `${x.chat}/messages/12`],
    ];
    for (const [name, token, path] of cases) {
      for (const method of ['put', 'delete'] as const) {
        const req = as(request(b.app)[method](`/api/hiku/conversations/${path}/rating`), token);
        const res = await (method === 'put' ? req.send({ rating: 'up' }) : req);
        expect([name, method, res.status, res.body]).toEqual([name, method, 404, { error: { code: 'not_found' } }]);
      }
    }
    expect(b.feedback.ratings.size).toBe(0);

    // A stranger gets the 404 whatever they send, an invalid body included.
    expect((await rate(b.app, T.int, x.chat, x.a, { nonsense: true })).status).toBe(404);

    // A chat the owner deleted is not found, for setting and for clearing.
    await rate(b.app, T.admin, x.chat, x.a);
    expect((await as(request(b.app).delete(`/api/hiku/conversations/${x.chat}`), T.admin)).status).toBe(204);
    expect((await rate(b.app, T.admin, x.chat, x.a)).status).toBe(404);
    expect((await unrate(b.app, T.admin, x.chat, x.a)).status).toBe(404);
  });

  it('is 404 to anyone Hiku is not visible to (a viewer, a user outside the pilot, no sign-in), and when Hiku is off', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    // A viewer's write is stopped earlier still, by the app's read-only guard (403, as for every Hiku write).
    expect((await rate(b.app, T.view, x.chat, x.a)).status).toBe(403);
    expect((await rate(b.app, T.out, x.chat, x.a)).status).toBe(404);
    for (const token of [T.view, T.out]) expect((await ratingsRead(b.app, token)).status).toBe(404);
    expect((await request(b.app).put(`/api/hiku/conversations/${x.chat}/messages/${x.a}/rating`).send({ rating: 'up' })).status).toBe(401);
    const off = createApp({ authDeps: { getUser } }) as express.Express;
    expect((await rate(off, T.admin, x.chat, x.a)).status).toBe(404);
  });

  it('answers 500 with a plain code when the store fails, never the store\'s words', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    b.feedback.failOn.add('rating_write');
    const res = await rate(b.app, T.admin, x.chat, x.a);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'hiku_error' } });
  });
});

describe('the chat read carries my ratings', () => {
  it('shows my rating on my Hiku replies after a reload, and nobody else\'s', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const second = (await b.mem.appendMessage({ conversationId: x.chat, author: 'hiku', kind: 'text', body: 'More.' })).messageId;
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'Wrong' });
    await rate(b.app, T.admin, x.chat, second, { rating: 'up' });
    const read = await as(request(b.app).get(`/api/hiku/conversations/${x.chat}`), T.admin);
    const byId = new Map((read.body.messages as Array<Record<string, unknown>>).map((m) => [m.id, m]));
    expect(byId.get(x.a)).toMatchObject({ rating: 'down', rating_note: 'Wrong' });
    expect(byId.get(second)).toMatchObject({ rating: 'up', rating_note: null });
    expect(byId.get(x.q)).not.toHaveProperty('rating');
    // Another user's rating of the same reply is never shown here: ratings are per user.
    b.feedback.ratings.set(`${INT_ID}|${x.a}`, { ...[...b.feedback.ratings.values()][0], userId: INT_ID, rating: 'up', note: null, order: 99 });
    const again = await as(request(b.app).get(`/api/hiku/conversations/${x.chat}`), T.admin);
    expect((again.body.messages as Array<Record<string, unknown>>).find((m) => m.id === x.a)).toMatchObject({ rating: 'down' });
  });

  it('still reads the chat when the ratings cannot be read', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    b.feedback.failOn.add('rating_read');
    const read = await as(request(b.app).get(`/api/hiku/conversations/${x.chat}`), T.admin);
    expect(read.status).toBe(200);
    expect(read.body.messages).toHaveLength(2);
  });
});

describe('the admin read of ratings', () => {
  async function seed(b: Built) {
    const out: Array<{ chat: string; a: string; token: string }> = [];
    const people: Array<[string, string]> = [[ADMIN_ID, T.admin], [INT_ID, T.int]];
    for (let i = 0; i < 5; i += 1) {
      const [id, token] = people[i % 2];
      clockMs += 60_000;
      const x = await exchange(b, id, `Question ${i}`, `Answer ${i}`);
      await rate(b.app, token, x.chat, x.a, i % 2 === 0 ? { rating: 'down', note: `Why ${i}` } : { rating: 'up' });
      out.push({ chat: x.chat, a: x.a, token });
    }
    return out;
  }

  it('is 404 to an interviewer and a viewer, and lists nothing without being asked right', async () => {
    const b = build();
    await seed(b);
    for (const token of [T.int, T.view, T.out]) expect((await ratingsRead(b.app, token)).status).toBe(404);
    for (const q of ['?rating=meh', '?limit=0', '?limit=51', '?limit=101', '?limit=x', '?from=2026-13-01', '?to=yesterday', '?from=2026-12-01&to=2026-06-01', '?from=2026-01-01&to=2026-12-23', '?cursor=zzz', '?rating=up&rating=down', '?rating[]=up']) {
      const res = await ratingsRead(b.app, T.admin, q);
      expect([q, res.status]).toEqual([q, 400]);
    }
  });

  it('lists every user\'s ratings newest first with the question, the reply and the context, and counts days', async () => {
    const b = build();
    await seed(b);
    const res = await ratingsRead(b.app, T.admin);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.window).toEqual({ from: '2026-11-24', to: '2026-12-23', timezone: 'Asia/Kolkata' });
    expect(res.body.totals).toEqual({ up: 2, down: 3, truncated: false });
    expect(res.body.daily).toEqual([{ day: '2026-12-23', up: 2, down: 3 }]);
    const rows = res.body.ratings as Array<Record<string, unknown>>;
    expect(rows.map((r) => (r.reply as { text: string }).text)).toEqual(['Answer 4', 'Answer 3', 'Answer 2', 'Answer 1', 'Answer 0']);
    expect(rows[0]).toMatchObject({ rating: 'down', note: 'Why 4', user_id: ADMIN_ID, question: { text: 'Question 4', truncated: false }, reply: { truncated: false }, chat_hidden: false, engine: 'step' });
    expect(rows[1]).toMatchObject({ rating: 'up', user_id: INT_ID, note: null });
    expect(res.body.next_cursor).toBeNull();
    // Never an e-mail address or a name.
    expect(JSON.stringify(res.body)).not.toContain(AT);
  });

  it('filters by rating (the day totals still show both), by day, and pages with a cursor', async () => {
    const b = build();
    await seed(b);
    const down = await ratingsRead(b.app, T.admin, '?rating=down');
    expect((down.body.ratings as Array<{ rating: string }>).map((r) => r.rating)).toEqual(['down', 'down', 'down']);
    expect(down.body.totals).toMatchObject({ up: 2, down: 3 });

    expect(((await ratingsRead(b.app, T.admin, '?from=2026-12-24&to=2026-12-24')).body.ratings as unknown[])).toEqual([]);
    expect(((await ratingsRead(b.app, T.admin, '?from=2026-12-23&to=2026-12-23')).body.ratings as unknown[])).toHaveLength(5);
    // The India day starts at 18:30 UTC the evening before: 08:00 UTC on the 23rd is the 23rd, 19:00 UTC on the 22nd is too.
    expect(((await ratingsRead(b.app, T.admin, '?from=2026-12-22&to=2026-12-22')).body.ratings as unknown[])).toEqual([]);

    const first = await ratingsRead(b.app, T.admin, '?limit=2');
    expect((first.body.ratings as unknown[]).length).toBe(2);
    expect(first.body.next_cursor).toEqual(expect.any(String));
    const second = await ratingsRead(b.app, T.admin, `?limit=2&cursor=${first.body.next_cursor}`);
    // Day totals ride with the first page only.
    expect(second.body.daily).toBeNull();
    expect(second.body.totals).toBeNull();
    const third = await ratingsRead(b.app, T.admin, `?limit=2&cursor=${second.body.next_cursor}`);
    expect(third.body.next_cursor).toBeNull();
    const all = [...first.body.ratings, ...second.body.ratings, ...third.body.ratings] as Array<{ reply: { text: string } }>;
    expect(all.map((r) => r.reply.text)).toEqual(['Answer 4', 'Answer 3', 'Answer 2', 'Answer 1', 'Answer 0']);
  });

  it('a deleted chat keeps its rating, note and day but none of its words; a cleared rating is gone', async () => {
    const b = build();
    const seeded = await seed(b);
    await as(request(b.app).delete(`/api/hiku/conversations/${seeded[0].chat}`), T.admin);
    await unrate(b.app, seeded[1].token, seeded[1].chat, seeded[1].a);
    const res = await ratingsRead(b.app, T.admin);
    const rows = res.body.ratings as Array<{ reply: { text: string } | null; question: unknown; chat_hidden: boolean; rating: string; note: string | null; rated_at: string; message_id: string }>;
    expect(rows).toHaveLength(4);
    const hidden = rows.find((r) => r.message_id === seeded[0].a)!;
    expect(hidden).toMatchObject({ chat_hidden: true, reply: null, question: null, rating: 'down', note: 'Why 0' });
    expect(hidden.rated_at).toEqual(expect.any(String));
    expect(rows.filter((r) => !r.chat_hidden).map((r) => r.reply!.text)).toEqual(['Answer 4', 'Answer 3', 'Answer 2']);
    // None of the deleted chat's words are anywhere in the answer.
    expect(JSON.stringify(res.body)).not.toContain('Answer 0');
    expect(JSON.stringify(res.body)).not.toContain('Question 0');
    // The day totals still count it.
    expect(res.body.totals).toMatchObject({ down: 3, up: 1 });
  });

  it('cuts each reply and question at 4,000 characters and says so; the page is at most 50 rows', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID, 'Q'.repeat(4_001), 'A'.repeat(5_000));
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down' });
    const row = (await ratingsRead(b.app, T.admin)).body.ratings[0];
    expect(row.reply).toEqual({ text: 'A'.repeat(4_000), truncated: true });
    expect(row.question).toEqual({ seq: 1, text: 'Q'.repeat(4_000), truncated: true });
    expect((await ratingsRead(b.app, T.admin, '?limit=50')).status).toBe(200);
    expect((await ratingsRead(b.app, T.admin, '?limit=51')).status).toBe(400);
    for (let i = 0; i < 52; i += 1) {
      const y = await exchange(b, ADMIN_ID, `q${i}`, `a${i}`);
      await rate(b.app, T.admin, y.chat, y.a, { rating: 'up' });
    }
    const full = await ratingsRead(b.app, T.admin);
    expect(full.body.ratings).toHaveLength(50);
    expect(full.body.next_cursor).toEqual(expect.any(String));
  });

  it('the question is the latest earlier user text in that chat, which can be an older one after a card or a multi-reply turn', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID, 'First question', 'First answer');
    await b.mem.appendMessage({ conversationId: x.chat, author: 'hiku', kind: 'card', body: 'A card', card: { type: 'confirm' } });
    const second = (await b.mem.appendMessage({ conversationId: x.chat, author: 'hiku', kind: 'text', body: 'Second reply of the same turn' })).messageId;
    await rate(b.app, T.admin, x.chat, second, { rating: 'down' });
    const row = (await ratingsRead(b.app, T.admin)).body.ratings[0];
    expect(row).toMatchObject({ question: { text: 'First question' }, reply: { text: 'Second reply of the same turn' } });
  });

  it('is audited before anything is sent, naming the ratings returned and no chat text', async () => {
    const b = build();
    await seed(b);
    audits = [];
    const res = await ratingsRead(b.app, T.admin, '?rating=down');
    const read = audits.find((a) => a.event === 'resource.list' && a.path.endsWith('/feedback/ratings'));
    expect(read).toBeDefined();
    expect(read!.userId).toBe(ADMIN_ID);
    expect(read!.metadata).toMatchObject({ resource: 'hiku_reply_rating', count: 3, rating: 'down' });
    const ids = (res.body.ratings as Array<{ id: string }>).map((r) => r.id);
    expect((read!.metadata as { rating_ids: string[] }).rating_ids).toEqual(ids);
    const flat = JSON.stringify(read);
    for (const text of ['Question', 'Answer', 'Why']) expect(flat).not.toContain(text);
  });

  it('fails closed: when the audit row cannot be written no chat text is returned', async () => {
    const b = build();
    await seed(b);
    setAuditSink(() => { throw new Error('audit store down'); });
    const res = await ratingsRead(b.app, T.admin);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'hiku_error' } });
    expect(JSON.stringify(res.body)).not.toMatch(/Answer|Question|Why/);
    // An async sink that rejects is the same.
    setAuditSink(async () => { throw new Error('audit store down'); });
    expect((await ratingsRead(b.app, T.admin)).status).toBe(500);
  });

  it('answers 500 with a plain code when the store fails', async () => {
    const b = build();
    b.feedback.failOn.add('rating_read');
    const res = await ratingsRead(b.app, T.admin);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'hiku_error' } });
  });
});

describe('what a rating records about the reply', () => {
  const asTurn = (b: Built, chat: string, messageIndex: number, model: string | null) => {
    const turnId = crypto.randomUUID();
    b.mem.turns.set(turnId, { id: turnId, conversationId: chat, userId: ADMIN_ID, state: 'done', ...(model ? { modelReported: model } : {}) } as never);
    b.mem.messages.get(chat)![messageIndex].turnId = turnId;
    return turnId;
  };

  it('records the model of the turn that wrote the reply and never overwrites it with nothing on a later press', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    const turnId = asTurn(b, x.chat, 1, 'claude-opus-5-5');
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'No' });
    expect([...b.feedback.ratings.values()][0]).toMatchObject({ turnId, modelReported: 'claude-opus-5-5' });
    // The turn row is gone (swept) by the next press: the stored model stays.
    b.mem.turns.delete(turnId);
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down' });
    expect([...b.feedback.ratings.values()][0]).toMatchObject({ modelReported: 'claude-opus-5-5', note: 'No' });
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'up' });
    expect([...b.feedback.ratings.values()][0]).toMatchObject({ rating: 'up', note: null, modelReported: 'claude-opus-5-5' });
  });

  it('records the engine only for a reply written under this process (an older reply\'s engine is not known)', async () => {
    const b = build({ HIKU_ENGINE: 'continuous' });
    const fresh = await exchange(b, ADMIN_ID);
    await rate(b.app, T.admin, fresh.chat, fresh.a, { rating: 'up' });
    expect([...b.feedback.ratings.values()][0].engine).toBe('continuous');
    const old = await exchange(b, ADMIN_ID, 'Old question', 'Old answer');
    b.mem.messages.get(old.chat)![1].createdAt = '2020-01-01T00:00:00.000Z';
    await rate(b.app, T.admin, old.chat, old.a, { rating: 'up' });
    expect([...b.feedback.ratings.values()].find((r) => r.messageId === old.a)!.engine).toBeNull();
  });

  it('cuts the agent name by characters, not by UTF-16 units', async () => {
    const b = build({ HIKU_USER_AGENTS_ENABLED: 'true' });
    const x = await exchange(b, ADMIN_ID);
    const name = '\u{1F600}'.repeat(40);
    const agent = await b.mine.insertAgent(ADMIN_ID, {
      name, icon: 'spark', colour: 'terracotta', description: '', instructions: 'Only talk about Pune.', inputs: [],
      answerStyle: 'short', areas: { candidates: true, agents: true, calling: true, ashby: true, reports: true, actions: false }, starter: '',
    });
    expect(await b.mine.setChatAgent(ADMIN_ID, x.chat, (agent as { id: string }).id)).toBe('ok');
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'up' });
    expect(Array.from([...b.feedback.ratings.values()][0].agentName ?? '')).toHaveLength(40);
  });

  it('a note sent after a clear is not resurrected by a press that sends none', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'down', note: 'Wrong week' });
    await unrate(b.app, T.admin, x.chat, x.a);
    expect((await rate(b.app, T.admin, x.chat, x.a, { rating: 'down' })).body.rating.note).toBeNull();
  });

  it('the chat read of a deleted chat is a 404 and carries no ratings', async () => {
    const b = build();
    const x = await exchange(b, ADMIN_ID);
    await rate(b.app, T.admin, x.chat, x.a, { rating: 'up' });
    expect((await as(request(b.app).delete(`/api/hiku/conversations/${x.chat}`), T.admin)).status).toBe(204);
    const read = await as(request(b.app).get(`/api/hiku/conversations/${x.chat}`), T.admin);
    expect(read.status).toBe(404);
    expect(JSON.stringify(read.body)).not.toContain('rating');
  });
});
