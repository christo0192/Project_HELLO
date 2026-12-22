/**
 * Ask Hiku chat names, rename and delete (routes under /api/hiku/conversations): the first message names
 * the chat, a catch-up names older "New chat" chats once, a typed name is never overwritten, rename is
 * 1 to 80 characters and the owner's only, delete hides the chat (nothing is removed) and refuses while a
 * reply runs or a card waits. In-memory stores and the scripted driver: no model, no database, no network.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink } from '../lib/audit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { HIKU_TEXT } from '../lib/hiku/messages.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver, type ScriptedOutcome } from '../lib/hiku/scripted-driver.js';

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
// Built at run time from plain words (never a token-shaped literal): one dot, long enough for the
// bearer sanity check in lib/auth.ts.
const JWT_HEAD = ['hiku', 'route', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VIEW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ROLE = '44444444-4444-4444-8444-444444444444';

const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-out`]: { id: OUT_ID, email: `out${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-view`]: { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
};
const T = { admin: `${JWT_HEAD}-admin`, int: `${JWT_HEAD}-int`, out: `${JWT_HEAD}-out`, view: `${JWT_HEAD}-view` };

let signIns = 0;
const getUser: TokenVerifier = async (token) => {
  signIns += 1;
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

function reply(say: string, toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = []): string {
  return `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: toolCalls, end_turn: toolCalls.length === 0 })}\n\`\`\`\n`;
}

interface Built {
  app: express.Express;
  rt: HikuRuntimeHandle;
  mem: MemoryHikuStore;
  driver: ScriptedDriver;
}

const runtimes: HikuRuntimeHandle[] = [];

function build(opts: { outcomes?: ScriptedOutcome[]; env?: Record<string, string>; } = {}): Built {
  const mem = new MemoryHikuStore();
  const driver = new ScriptedDriver(opts.outcomes ?? []);
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${VIEW_ID}`, ...opts.env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeDriver: () => driver,
    fetchImpl: (async () => Response.json({ error: 'no' }, { status: 404 })) as unknown as typeof fetch,
    port: 1,
    machineId: 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  return { app, rt, mem, driver };
}


const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const cid = () => crypto.randomUUID();

async function newPlainChat(app: express.Express, token = T.admin, body: Record<string, unknown> = {}): Promise<string> {
  const res = await as(request(app).post('/api/hiku/conversations'), token).send(body);
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting');
}

const listTitles = async (app: express.Express, token = T.admin) =>
  ((await as(request(app).get('/api/hiku/conversations'), token)).body.conversations as Array<{ id: string; title: string }>).map((c) => c.title);

/** The names after the naming that follows each answer has run (it runs beside the turn, after the 202). */
async function titlesSettled(app: express.Express, token = T.admin): Promise<string[]> {
  const end = Date.now() + 1_500;
  let titles = await listTitles(app, token);
  while (titles.includes('New chat') && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 10));
    titles = await listTitles(app, token);
  }
  return titles;
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

const send = (app: express.Express, id: string, text: string, token = T.admin) =>
  as(request(app).post(`/api/hiku/conversations/${id}/messages`), token).send({ client_message_id: cid(), text });

describe('the first message names the chat', () => {
  it('sets the title from the message, shown in the list and the chat read at once', async () => {
    const { app, mem } = build({ outcomes: [reply('Here you go.')] });
    const id = await newPlainChat(app);
    expect(await listTitles(app)).toEqual(['New chat']);
    const post = await send(app, id, '  How many   people applied\nthis week?  ');
    expect(post.status).toBe(202);
    expect(await titlesSettled(app)).toEqual(['How many people applied this week?']);
    expect((await as(request(app).get(`/api/hiku/conversations/${id}`), T.admin)).body.conversation.title).toBe('How many people applied this week?');
    await waitFor(async () => !(await new MemoryHikuChatStore(mem).activeTurn(id)));
  });

  it('cuts a long first message at a word with an ellipsis, drops a leading mention, and never leaves it empty', async () => {
    const { app } = build({ outcomes: [reply('a'), reply('b')] });
    const long = await newPlainChat(app);
    await send(app, long, 'Please show me every candidate who scored above average on the sales scenario last month');
    const mention = await newPlainChat(app);
    await send(app, mention, '@Sourcing who is free on Friday?');
    const titles = await titlesSettled(app);
    expect(titles).toContain('Please show me every candidate who scored above average on…');
    expect(titles).toContain('who is free on Friday?');
    expect(titles).not.toContain('New chat');
  });

  it('only the first message: a later message keeps the name', async () => {
    const { app, mem } = build({ outcomes: [reply('one'), reply('two')] });
    const id = await newPlainChat(app);
    await send(app, id, 'First question');
    expect(await titlesSettled(app)).toEqual(['First question']);
    await waitFor(async () => !(await new MemoryHikuChatStore(mem).activeTurn(id)));
    await send(app, id, 'A completely different second question');
    expect(await listTitles(app)).toEqual(['First question']);
  });

  it('a title the person typed is never overwritten by the automatic name', async () => {
    const { app, mem } = build({ outcomes: [reply('one'), reply('two')] });
    // Made with a title of its own.
    const own = await newPlainChat(app, T.admin, { title: 'Quarterly plan' });
    await send(app, own, 'Something unrelated');
    // Renamed before its first message.
    const renamed = await newPlainChat(app);
    expect((await as(request(app).patch(`/api/hiku/conversations/${renamed}`), T.admin).send({ title: 'Mine' })).status).toBe(200);
    await send(app, renamed, 'Another unrelated thing');
    await new Promise((r) => setTimeout(r, 100));
    expect((await listTitles(app)).sort()).toEqual(['Mine', 'Quarterly plan']);
    await waitFor(async () => !(await new MemoryHikuChatStore(mem).activeTurn(own)) && !(await new MemoryHikuChatStore(mem).activeTurn(renamed)));
  });

  it('a rejected message names nothing', async () => {
    const { app } = build({ outcomes: [reply('one')] });
    const id = await newPlainChat(app);
    const bad = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: '   ' });
    expect(bad.status).toBe(400);
    expect(await listTitles(app)).toEqual(['New chat']);
  });
});

describe('older chats still called "New chat"', () => {
  it('are named from their first user message the first time they are listed, written once', async () => {
    const { app, mem } = build();
    const chats = new MemoryHikuChatStore(mem);
    const old = mem.addConversation({ ownerId: ADMIN_ID });
    await mem.appendMessage({ conversationId: old.id, author: 'hiku', kind: 'text', body: 'A notice before anything' });
    await mem.appendMessage({ conversationId: old.id, author: 'user', kind: 'text', body: 'Which agents are live right now?' });
    await mem.appendMessage({ conversationId: old.id, author: 'user', kind: 'text', body: 'And paused?' });
    const empty = mem.addConversation({ ownerId: ADMIN_ID });
    const typed = mem.addConversation({ ownerId: ADMIN_ID, title: 'Kept as typed' });
    await mem.appendMessage({ conversationId: typed.id, author: 'user', kind: 'text', body: 'Would be a new name' });
    const theirs = mem.addConversation({ ownerId: INT_ID });
    await mem.appendMessage({ conversationId: theirs.id, author: 'user', kind: 'text', body: 'Another person chat' });

    const list = await as(request(app).get('/api/hiku/conversations'), T.admin);
    const byId = new Map((list.body.conversations as Array<{ id: string; title: string }>).map((c) => [c.id, c.title]));
    expect(byId.get(old.id)).toBe('Which agents are live right now?');
    expect(byId.get(empty.id)).toBe('New chat');
    expect(byId.get(typed.id)).toBe('Kept as typed');
    expect(byId.has(theirs.id)).toBe(false);
    // Written, not just shown; and not another person's chat.
    expect((await chats.getConversation(old.id))?.title).toBe('Which agents are live right now?');
    expect((await chats.getConversation(theirs.id))?.title).toBe('New chat');
    // Opening one chat names it too.
    const open = mem.addConversation({ ownerId: ADMIN_ID });
    await mem.appendMessage({ conversationId: open.id, author: 'user', kind: 'text', body: 'Opened first' });
    expect((await as(request(app).get(`/api/hiku/conversations/${open.id}`), T.admin)).body.conversation.title).toBe('Opened first');
    expect((await chats.getConversation(open.id))?.title).toBe('Opened first');
  });
});

describe('rename', () => {
  it('saves a trimmed one-line name; 1 to 80 characters; extra fields and bad text are refused', async () => {
    const { app } = build();
    const id = await newPlainChat(app);
    const ok = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: '  Hiring   plan\nQ1 ' });
    expect(ok.status).toBe(200);
    expect(ok.body.conversation).toMatchObject({ id, title: 'Hiring plan Q1' });
    expect(await listTitles(app)).toEqual(['Hiring plan Q1']);
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: 'x'.repeat(80) })).status).toBe(200);
    for (const bad of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(81) }, { title: 5 }, {}, { title: 'ok', extra: 1 }, { title: '\u0000' }]) {
      const res = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
    }
    expect((await listTitles(app))[0]).toBe('x'.repeat(80));
  });

  it("another user's chat, a missing chat and a malformed id all answer the same 404", async () => {
    const { app } = build();
    const id = await newPlainChat(app);
    const other = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.int).send({ title: 'Stolen' });
    const missing = await as(request(app).patch(`/api/hiku/conversations/${crypto.randomUUID()}`), T.int).send({ title: 'Stolen' });
    const malformed = await as(request(app).patch('/api/hiku/conversations/nope'), T.int).send({ title: 'Stolen' });
    for (const r of [other, missing, malformed]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: { code: 'not_found' } });
    }
    // A stranger gets the 404 even with a body that would be refused for the owner.
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.int).send({ title: '' })).status).toBe(404);
    expect(await listTitles(app)).toEqual(['New chat']);
    // A viewer never reaches it; a person Hiku is not for gets the missing-path 404.
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.view).send({ title: 'x' })).status).toBe(403);
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.out).send({ title: 'x' })).status).toBe(404);
  });

  it('works while Hiku is answering in the chat', async () => {
    const { app } = build({ outcomes: [{ hang: true }] });
    const id = await newPlainChat(app);
    const post = await send(app, id, 'hello');
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: 'During a reply' })).status).toBe(200);
    expect(await listTitles(app)).toEqual(['During a reply']);
    await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
  });
});

describe('delete', () => {
  it('hides the chat: gone from the list and not found by id, nothing removed from the record', async () => {
    const { app, mem } = build({ outcomes: [reply('Hi.')] });
    const id = await newPlainChat(app);
    const keep = await newPlainChat(app);
    await send(app, id, 'hello there');
    await waitFor(async () => !(await new MemoryHikuChatStore(mem).activeTurn(id)));
    const turnsBefore = mem.turns.size;
    const messagesBefore = mem.messagesOf(id).length;
    expect(messagesBefore).toBeGreaterThanOrEqual(2);

    const res = await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin);
    expect(res.status).toBe(204);
    expect((await as(request(app).get('/api/hiku/conversations'), T.admin)).body.conversations.map((c: { id: string }) => c.id)).toEqual([keep]);
    for (const path of [`/api/hiku/conversations/${id}`, `/api/hiku/conversations/${id}/progress`, `/api/hiku/conversations/${id}/events?after=0`]) {
      const gone = await as(request(app).get(path), T.admin);
      expect(gone.status, path).toBe(404);
      expect(gone.body).toEqual({ error: { code: 'not_found' } });
    }
    expect((await send(app, id, 'still there?')).status).toBe(404);
    expect((await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: 'x' })).status).toBe(404);
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(404);
    // The audit trail stays: the row is only marked, its messages and turns are untouched.
    expect(mem.conversations.get(id)?.status).toBe('archived');
    expect(mem.messagesOf(id)).toHaveLength(messagesBefore);
    expect(mem.turns.size).toBe(turnsBefore);
  });

  it("only the owner: another user's chat answers like a missing one and stays", async () => {
    const { app, mem } = build();
    const id = await newPlainChat(app);
    const other = await as(request(app).delete(`/api/hiku/conversations/${id}`), T.int);
    const missing = await as(request(app).delete(`/api/hiku/conversations/${crypto.randomUUID()}`), T.int);
    expect(other.status).toBe(404);
    expect(other.body).toEqual(missing.body);
    expect(mem.conversations.get(id)?.status).toBe('active');
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.view)).status).toBe(403);
  });

  it('is refused with a plain sentence while a reply runs, and works after it ends', async () => {
    const { app, mem } = build({ outcomes: [{ hang: true }] });
    const id = await newPlainChat(app);
    const post = await send(app, id, 'working on it');
    const busy = await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin);
    expect(busy.status).toBe(409);
    expect(busy.body.error).toEqual({ code: 'busy_conversation', message: HIKU_TEXT.busyConversation });
    await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'cancelled');
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(204);
  });

  it('is refused while a confirmation card waits; an expired card does not hold it', async () => {
    const { app, mem } = build();
    const id = await newPlainChat(app);
    const card = { id: 'p1', conversationId: id, toolCallId: 'tc', userId: ADMIN_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: 'pending' as const, decidedBy: null, decidedAt: null, result: null, createdAt: new Date().toISOString() };
    mem.pendingActions.push(card);
    const waiting = await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin);
    expect(waiting.status).toBe(409);
    expect(waiting.body.error).toEqual({ code: 'card_waiting', message: HIKU_TEXT.cardWaitingConversation });
    expect(mem.conversations.get(id)?.status).toBe('active');
    card.expiresAt = new Date(Date.now() - 60_000).toISOString();
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(204);
  });

  it('frees a place under the open-chat cap; the old archive route hides the same way', async () => {
    const { app } = build({ env: { HIKU_MAX_ACTIVE_CONVERSATIONS: '2' } });
    const a = await newPlainChat(app);
    const b = await newPlainChat(app);
    expect((await as(request(app).post('/api/hiku/conversations'), T.admin).send({})).status).toBe(409);
    expect((await as(request(app).delete(`/api/hiku/conversations/${a}`), T.admin)).status).toBe(204);
    expect((await as(request(app).post(`/api/hiku/conversations/${b}/archive`), T.admin)).status).toBe(200);
    expect((await as(request(app).get(`/api/hiku/conversations/${b}`), T.admin)).status).toBe(404);
    expect((await as(request(app).post('/api/hiku/conversations'), T.admin).send({})).status).toBe(201);
  });

  it('S1: a turn that started between the checks and the hide is stopped', async () => {
    const { app, mem, rt } = build({ outcomes: [{ hang: true }] });
    const id = await newPlainChat(app);
    const post = await send(app, id, 'a long question');
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'running');
    // The first look finds no turn (the send had not landed yet); the second one, after the hide, does.
    const real = rt.chats.activeTurn.bind(rt.chats);
    const spy = vi.spyOn(rt.chats, 'activeTurn').mockImplementationOnce(async () => null).mockImplementation(real);
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(204);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(mem.conversations.get(id)?.status).toBe('archived');
    // Stopped: it may end as cancelled, or as failed when it cannot write its last words into the hidden chat.
    await waitFor(async () => !['queued', 'running'].includes((await mem.getTurn(post.body.turn_id))?.state ?? 'queued'));
  });

  it('S2: refused while a confirmed action has not reported its outcome; allowed once it has', async () => {
    const { app, mem } = build();
    const id = await newPlainChat(app);
    const action = { id: 'p2', conversationId: id, toolCallId: 'tc', userId: ADMIN_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: 'confirmed' as 'confirmed' | 'executed', decidedBy: 'button', decidedAt: new Date().toISOString(), result: null as Record<string, unknown> | null, createdAt: new Date().toISOString() };
    mem.pendingActions.push(action as never);
    const refused = await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toEqual({ code: 'card_waiting', message: HIKU_TEXT.actionRunningConversation });
    expect(mem.conversations.get(id)?.status).toBe('active');
    action.state = 'executed';
    action.result = { status: 'executed' };
    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(204);
  });

  it('N7: the continuous engine\'s stored session for the chat is dropped, best effort', async () => {
    const { app, rt } = build();
    const drop = vi.spyOn(rt, 'dropSession').mockRejectedValueOnce(new Error('store down')).mockResolvedValue(undefined);
    const a = await newPlainChat(app);
    const b = await newPlainChat(app);
    // A failing drop never fails the delete.
    expect((await as(request(app).delete(`/api/hiku/conversations/${a}`), T.admin)).status).toBe(204);
    expect((await as(request(app).delete(`/api/hiku/conversations/${b}`), T.admin)).status).toBe(204);
    expect(drop).toHaveBeenNthCalledWith(1, a, ADMIN_ID);
    expect(drop).toHaveBeenNthCalledWith(2, b, ADMIN_ID);
  });
});

describe('invisible characters, the default title, grapheme cuts', () => {
  it('S8: a first message or a rename of only invisible characters gives no blank title', async () => {
    const { app } = build({ outcomes: [reply('ok')] });
    const blank = ['\u200B', '\u200E', '\u202E', '\u3164', '\u2800', '\uFEFF'].join('');
    const id = await newPlainChat(app);
    // Only the invisible characters are not even a message the server keeps, so type something around them too.
    await send(app, id, `${blank} hello${blank} there${blank}`);
    expect(await titlesSettled(app)).toEqual(['hello there']);
    for (const bad of [blank, ` ${blank} `]) {
      const res = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: bad });
      expect(res.status).toBe(400);
    }
    const ok = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: `Q1${blank} plan` });
    expect(ok.body.conversation.title).toBe('Q1 plan');
  });

  it('S8: a first message that names nothing leaves the chat "New chat" and is not tried again by the list', async () => {
    const { app, mem, rt } = build();
    const spy = vi.spyOn(rt.chats, 'firstUserTexts');
    const chat = mem.addConversation({ ownerId: ADMIN_ID });
    await mem.appendMessage({ conversationId: chat.id, author: 'user', kind: 'text', body: '\u200B\u3164\u2800' });
    for (let i = 0; i < 3; i += 1) expect(await listTitles(app)).toEqual(['New chat']);
    // Read once, then skipped for the rest of the process.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('S6: a chat whose first user message is beyond the window is not read again; others are named in batches of 8', async () => {
    const { app, mem, rt } = build();
    const spy = vi.spyOn(rt.chats, 'firstUserTexts');
    const beyond = mem.addConversation({ ownerId: ADMIN_ID });
    for (let i = 0; i < 4; i += 1) await mem.appendMessage({ conversationId: beyond.id, author: 'hiku', kind: 'text', body: `notice ${i}` });
    await mem.appendMessage({ conversationId: beyond.id, author: 'user', kind: 'text', body: 'too late to name' });
    const calls: number[] = [];
    for (let i = 0; i < 19; i += 1) {
      const c = mem.addConversation({ ownerId: ADMIN_ID });
      await mem.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: `Question number ${i}` });
    }
    await as(request(app).get('/api/hiku/conversations'), T.admin);
    for (const call of spy.mock.calls) calls.push((call[0] as string[]).length);
    expect(Math.max(...calls)).toBeLessThanOrEqual(8);
    expect(calls.reduce((a, b) => a + b, 0)).toBe(20);
    const titles = await listTitles(app);
    expect(titles.filter((t) => t === 'New chat')).toHaveLength(1);
    expect(titles.filter((t) => t.startsWith('Question number'))).toHaveLength(19);
    // Second list: only the chat that is not named yet could be read, and it is skipped for good.
    spy.mockClear();
    await as(request(app).get('/api/hiku/conversations'), T.admin);
    expect(spy).not.toHaveBeenCalled();
  });

  it('S5: the first send is answered even when the naming read never returns', async () => {
    const { app, rt } = build({ outcomes: [reply('Here.')] });
    vi.spyOn(rt.chats, 'firstUserTexts').mockImplementation(() => new Promise(() => undefined));
    const id = await newPlainChat(app);
    const post = await send(app, id, 'a question that cannot be named');
    expect(post.status).toBe(202);
  });

  it('N1: renaming to exactly the default title is refused with a plain sentence', async () => {
    const { app } = build();
    const id = await newPlainChat(app);
    const res = await as(request(app).patch(`/api/hiku/conversations/${id}`), T.admin).send({ title: '  New   chat ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'invalid_request', message: HIKU_TEXT.renameToDefault });
  });

  it('N2: a long first message is cut on a whole character, never inside an emoji', async () => {
    const { app } = build({ outcomes: [reply('ok')] });
    const id = await newPlainChat(app);
    await send(app, id, '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'.repeat(70));
    const [title] = await titlesSettled(app);
    expect(title.endsWith('…')).toBe(true);
    expect(title.slice(0, -1)).toBe('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'.repeat((title.length - 1) / 8));
  });
});
