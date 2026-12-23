/**
 * Ask Hiku routes (M047 S3.2) against createApp: the engine on the in-memory store with the scripted
 * driver (no model call), the loopback route client on a fake fetch, or on the app itself listening
 * on 127.0.0.1 for the auth-count and forwarded-address tests. No database, no network.
 *
 * Covers: HIKU_ENABLED unset (every /api/hiku path 404 with no database call, /api/me unchanged);
 * visibility (role, pilot, shared viewer) and ownership; the message -> turn -> events -> turn end
 * flow with a read tool; idempotent re-post; the 409 cases; the long-poll (immediate idle, wake,
 * coalescing, held-poll cap, abort); cancel; a runner that rejects; the pending-card decline; a
 * loopback 429; the read-only red-team set; the design-11 auth count; X-Forwarded-For on loopback.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, getClientIp, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink } from '../lib/audit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { HIKU_TEXT } from '../lib/hiku/messages.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { cleanTitle } from '../routes/hiku.js';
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

/** A fake loopback fetch answering each wrapped route with its real shape. */
function routeFetch(overrides: Record<string, () => Response> = {}) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    seen.push({ url: u.pathname, headers: (init?.headers ?? {}) as Record<string, string> });
    const o = overrides[u.pathname];
    if (o) return o();
    if (u.pathname === '/api/roles') {
      return Response.json([{ id: ROLE, title: 'Sales advisor', agent_name: 'Christy', bot_type: 'cold', screening_template: [{ id: 'q1', question: 'Why?' }], ashby_mapping_statuses: ['enabled'], owner_email: `x${AT}y.com` }]);
    }
    if (u.pathname === '/api/phone/health') return Response.json({ ok: true, enabled: false, status: 'disabled', reasons: ['phone_screening_disabled'], admission: null });
    if (u.pathname === '/api/phone/halt-state') return Response.json({ ok: true, enabled: false, admission: null });
    return Response.json({ error: 'Role not found' }, { status: 404 });
  });
  return { impl: impl as unknown as typeof fetch, seen };
}

interface Built {
  app: express.Express;
  rt: HikuRuntimeHandle;
  mem: MemoryHikuStore;
  driver: ScriptedDriver;
  fetch: ReturnType<typeof routeFetch>;
}

const runtimes: HikuRuntimeHandle[] = [];

function build(opts: { outcomes?: ScriptedOutcome[]; env?: Record<string, string>; fetch?: ReturnType<typeof routeFetch>; port?: () => number; realFetch?: boolean } = {}): Built {
  const mem = new MemoryHikuStore();
  const driver = new ScriptedDriver(opts.outcomes ?? []);
  const f = opts.fetch ?? routeFetch();
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${VIEW_ID}`, ...opts.env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeDriver: () => driver,
    fetchImpl: opts.realFetch ? undefined : f.impl,
    port: opts.port ?? 1,
    machineId: 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  return { app, rt, mem, driver, fetch: f };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const cid = () => crypto.randomUUID();

async function newChat(app: express.Express, token = T.admin): Promise<string> {
  const res = await as(request(app).post('/api/hiku/conversations'), token).send({ kind: 'setup_christy', title: 'Senior Backend Engineer screening' });
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

/** Poll like the client: until idle or turn_end; returns every event. */
async function pollToEnd(app: express.Express, id: string, token = T.admin, after = 0) {
  const events: Array<Record<string, unknown>> = [];
  let last = after;
  for (let i = 0; i < 20; i += 1) {
    const res = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=${last}`), token);
    expect(res.status).toBe(200);
    events.push(...res.body.events);
    last = res.body.last_seq ?? last;
    if (res.body.idle || res.body.events.some((e: { type: string }) => e.type === 'turn_end')) break;
  }
  return events;
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting');
}

beforeEach(() => {
  signIns = 0;
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

// ── switched off ────────────────────────────────────────────────────────

describe('HIKU_ENABLED unset: nothing changes', () => {
  it('every /api/hiku path is 404 with no database call, for both a missing and a null runtime', async () => {
    const { supabase } = await import('../lib/supabase.js');
    for (const app of [createApp({ authDeps: { getUser } }), createApp({ authDeps: { getUser }, hiku: null })]) {
      (supabase.from as ReturnType<typeof vi.fn>).mockClear();
      (supabase.rpc as ReturnType<typeof vi.fn>).mockClear();
      const id = cid();
      const calls = [
        as(request(app).get('/api/hiku/conversations'), T.admin),
        as(request(app).post('/api/hiku/conversations'), T.admin).send({}),
        as(request(app).get(`/api/hiku/conversations/${id}`), T.admin),
        as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' }),
        as(request(app).get(`/api/hiku/conversations/${id}/events?after=0`), T.admin),
        as(request(app).get(`/api/hiku/conversations/${id}/progress`), T.admin),
        as(request(app).post(`/api/hiku/turns/${id}/cancel`), T.admin),
        as(request(app).get('/api/hiku/health'), T.admin),
      ];
      for (const r of calls) {
        const res = await r;
        expect(res.status).toBe(404);
        // Only the pre-existing global per-IP bucket ran, and the answer is Express's own 404, as before.
        expect(res.headers['x-ratelimit-limit']).toBe('300');
        expect(res.text).toMatch(/^<!DOCTYPE html>[\s\S]*Cannot (GET|POST) \/api\/hiku\//);
      }
      expect(supabase.from).not.toHaveBeenCalled();
      expect(supabase.rpc).not.toHaveBeenCalled();
    }
  });

  it('/api/me answers exactly the old body (no hiku key)', async () => {
    const res = await as(request(createApp({ authDeps: { getUser } })).get('/api/me'), T.admin);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: ADMIN_ID, email: `dana.admin${AT}example.com`, role: 'admin', active: true, legacyBrowserScreeningEnabled: true, principal: 'staff' });
    expect('hiku' in res.body).toBe(false);
  });

  it('createHikuRuntime builds nothing with the default environment', () => {
    const makeStore = vi.fn();
    expect(createHikuRuntime({ env: {}, makeStore })).toBeNull();
    expect(makeStore).not.toHaveBeenCalled();
  });
});

// ── visibility and ownership ────────────────────────────────────────────

describe('who may use Hiku', () => {
  it('pilot interviewers and admins only; /api/me says hiku:true only for them', async () => {
    const { app } = build();
    expect((await request(app).get('/api/hiku/health')).status).toBe(401);
    expect((await as(request(app).get('/api/hiku/health'), T.admin)).status).toBe(200);
    expect((await as(request(app).get('/api/hiku/health'), T.int)).status).toBe(200);
    expect((await as(request(app).get('/api/hiku/health'), T.out)).status).toBe(404);
    expect((await as(request(app).get('/api/hiku/health'), T.view)).status).toBe(404);
    // A viewer's write never reaches the router (the existing read-only guard answers first).
    expect((await as(request(app).post('/api/hiku/conversations'), T.view).send({})).status).toBe(403);
    expect((await as(request(app).get('/api/me'), T.admin)).body.hiku).toBe(true);
    expect((await as(request(app).get('/api/me'), T.int)).body.hiku).toBe(true);
    expect('hiku' in (await as(request(app).get('/api/me'), T.out)).body).toBe(false);
    expect('hiku' in (await as(request(app).get('/api/me'), T.view)).body).toBe(false);
  });

  it('health reports Hiku state: requested effort, allowance, today, capabilities', async () => {
    const { app } = build();
    const res = await as(request(app).get('/api/hiku/health'), T.int);
    expect(res.body).toMatchObject({
      enabled: true, brain_configured: false, login_state: 'unknown', halted: false, model: 'claude-opus-5-5', effort: 'requested: medium',
      allowance: { utilization: null, stop_at: 0.95 }, today: { steps_used: 0, steps_limit: 100 }, capabilities_on: ['reads'],
    });
  });

  it('chats belong to their owner: another user, an admin included, gets 404 on every chat route', async () => {
    const { app, mem } = build();
    const mine = await newChat(app, T.int);
    await mem.appendMessage({ conversationId: mine, author: 'user', kind: 'text', body: 'hello', clientMessageId: cid() });
    const turnQ = await mem.enqueueTurn({ turnId: cid(), conversationId: mine, userId: INT_ID, trigger: 'message', modelRequested: 'claude-opus-5-5', effortRequested: 'medium', promptSha: 'a'.repeat(64), machineId: 'elsewhere', leaseSeconds: 90, queueMax: 10, userQueuedMax: 1 });
    expect(turnQ).toBe('queued');
    const turnId = [...mem.turns.keys()][0];
    for (const token of [T.admin]) {
      expect((await as(request(app).get(`/api/hiku/conversations/${mine}`), token)).status).toBe(404);
      expect((await as(request(app).get(`/api/hiku/conversations/${mine}/events?after=0`), token)).status).toBe(404);
      expect((await as(request(app).get(`/api/hiku/conversations/${mine}/progress`), token)).status).toBe(404);
      expect((await as(request(app).post(`/api/hiku/conversations/${mine}/messages`), token).send({ client_message_id: cid(), text: 'x' })).status).toBe(404);
      expect((await as(request(app).post(`/api/hiku/turns/${turnId}/cancel`), token)).status).toBe(404);
    }
    expect((await as(request(app).get('/api/hiku/conversations'), T.admin)).body.conversations).toEqual([]);
    expect((await as(request(app).get('/api/hiku/conversations/not-a-uuid'), T.int)).status).toBe(404);
    expect((await as(request(app).get(`/api/hiku/conversations/${cid()}`), T.int)).status).toBe(404);
    const own = await as(request(app).get(`/api/hiku/conversations/${mine}`), T.int);
    expect(own.status).toBe(200);
    expect(own.body.conversation).toMatchObject({ id: mine, title: 'Senior Backend Engineer screening', kind: 'setup_christy', status: 'active' });
    expect(own.body.messages.map((m: { body: string }) => m.body)).toEqual(['hello']);
    expect(own.body.turn).toMatchObject({ id: turnId, state: 'queued', status: { kind: 'queued', position: 1, text: "You're 1st in line" } });
    expect((await as(request(app).get('/api/hiku/conversations'), T.int)).body.conversations.map((c: { id: string }) => c.id)).toEqual([mine]);
  });

  it('validates the create body', async () => {
    const { app } = build();
    expect((await as(request(app).post('/api/hiku/conversations'), T.admin).send({ kind: 'delete_everything' })).status).toBe(400);
    expect((await as(request(app).post('/api/hiku/conversations'), T.admin).send({ owner_id: INT_ID })).status).toBe(400);
    const res = await as(request(app).post('/api/hiku/conversations'), T.admin).send({ title: '  \u0007  ' });
    expect(res.body.conversation).toMatchObject({ title: 'New chat', kind: 'other' });
  });
});

// ── the turn ────────────────────────────────────────────────────────────

describe('message -> turn -> events -> turn end', () => {
  it('runs a read tool through the loopback client with the user token, then answers', async () => {
    const { app, mem, fetch, driver } = build({
      outcomes: [reply('Looking.', [{ tool: 'agents.list', args: {} }]), reply('You have one agent, Sales advisor, and it is live.')],
    });
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).set('X-Forwarded-For', '198.51.100.20').send({ client_message_id: cid(), text: 'What agents do I have?' });
    expect(post.status).toBe(202);
    expect(post.body).toMatchObject({ status: 'queued', duplicate: false, message: { seq: 1 } });
    const events = await pollToEnd(app, id);
    const bodies = events.filter((e) => e.type === 'message').map((e) => (e.message as { body: string }).body);
    expect(bodies).toEqual(expect.arrayContaining(['What agents do I have?', 'You have one agent, Sales advisor, and it is live.']));
    // Calibration slice 1: one reply per question: the line beside the tool call was the status line only.
    expect(bodies).not.toContain('Looking.');
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done');
    expect(fetch.seen.map((s) => s.url)).toEqual(['/api/roles']);
    expect(fetch.seen[0].headers.authorization).toBe(`Bearer ${T.admin}`);
    expect(mem.toolCalls).toHaveLength(1);
    expect(mem.toolCalls[0]).toMatchObject({ tool: 'agents.list', state: 'ok', label: 'Reading the agents' });
    // The model saw the shaped data, never the owner's e-mail; the first name only.
    expect(driver.calls[1].transcript).toContain('Sales advisor');
    expect(driver.calls[1].transcript).not.toContain('y.com');
    expect(driver.calls[0].transcript).toContain('Dana');
    expect(driver.calls[0].transcript).not.toContain('dana.admin');
    // The token is in no table and was never sent to the brain.
    const tables = JSON.stringify({ c: [...mem.conversations.values()], m: [...mem.messages.values()], t: [...mem.turns.values()], tc: mem.toolCalls, s: mem.steps });
    expect(tables).not.toContain(T.admin);
    expect(JSON.stringify(driver.calls)).not.toContain(JWT_HEAD);
    const progress = await as(request(app).get(`/api/hiku/conversations/${id}/progress`), T.admin);
    expect(progress.body).toMatchObject({ progress: { role_and_jd: 'not_started' }, actions: [{ tool: 'agents.list', label: 'Reading the agents', state: 'ok', http_status: 200 }] });
  });

  it('calibration slice 1: an answer to the chat\'s choices is stored in plain words, tied to its card, once', async () => {
    const choices = { questions: [{ header: 'Which job', question: 'Which job do you mean?', multi_select: false, options: [{ label: 'Sales advisor', description: 'The live one' }, { label: 'Data Analyst', description: 'Paused' }] }] };
    const { app, mem } = build({
      outcomes: [
        `Two could fit.\n\n\`\`\`hiku-actions\n${JSON.stringify({ choices, end_turn: true })}\n\`\`\`\n`,
        reply('Sales advisor it is.'),
      ],
    });
    const id = await newChat(app);
    const first = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'how is the job doing?' });
    expect(first.status).toBe(202);
    await waitFor(async () => (await mem.getTurn(first.body.turn_id))?.state === 'done');
    const detail = await as(request(app).get(`/api/hiku/conversations/${id}`), T.admin);
    const card = detail.body.messages.find((m: { card: { type?: string } | null }) => m.card?.type === 'choices');
    expect(card).toMatchObject({ author: 'hiku', kind: 'text', body: 'Two could fit.', card: { type: 'choices', v: 1, questions: choices.questions } });
    // Text and an answer together, a bad index, or no such card: 400.
    expect((await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'x', choices_answer: { message_id: card.id, answers: [{ picked: [0] }] } })).status).toBe(400);
    expect((await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), choices_answer: { message_id: card.id, answers: [{ picked: [2] }] } })).body.error.code).toBe('answer_invalid');
    expect((await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), choices_answer: { message_id: cid(), answers: [{ picked: [0] }] } })).body.error.code).toBe('choices_not_found');
    const answer = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), choices_answer: { message_id: card.id, answers: [{ picked: [0] }] } });
    expect(answer.status).toBe(202);
    expect(answer.body.message).toMatchObject({ body: 'Which job: Sales advisor', card: { type: 'choices_answer', message_id: card.id, seq: card.seq } });
    await waitFor(async () => (await mem.getTurn(answer.body.turn_id))?.state === 'done');
    // A second answer is refused with the fixed sentence: the card is locked.
    const again = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), choices_answer: { message_id: card.id, answers: [{ picked: [1] }] } });
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({ code: 'choices_settled', message: 'Those choices were already answered. Type your answer instead.' });
  });

  it('is idempotent on client_message_id: a re-post while running returns the same turn; after the answer, a duplicate', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { app, mem } = build({ outcomes: [async () => { await gate; return reply('Done.'); }] });
    const id = await newChat(app);
    const body = { client_message_id: cid(), text: 'hello' };
    const first = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send(body);
    const again = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send(body);
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ duplicate: true, turn_id: first.body.turn_id, message: first.body.message });
    release();
    await waitFor(async () => (await mem.getTurn(first.body.turn_id))?.state === 'done');
    const late = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send(body);
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ status: 'duplicate', turn_id: null });
    expect(mem.messagesOf(id).filter((m) => m.author === 'user')).toHaveLength(1);
    expect(mem.turns.size).toBe(1);
  });

  it('409: a busy chat, an archived chat, a halted Hiku; 400 for a bad body; 409/503 from the queue', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { app, mem } = build({ outcomes: [async () => { await gate; return reply('ok'); }] });
    const id = await newChat(app);
    await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'one' });
    const busy = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'two' });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toEqual({ code: 'busy_conversation', message: HIKU_TEXT.busyConversation });
    expect(mem.messagesOf(id).map((m) => m.body)).toEqual(['one']);
    release();
    for (const bad of [{ text: 'x' }, { client_message_id: 'nope', text: 'x' }, { client_message_id: cid(), text: '   ' }, { client_message_id: cid(), text: 'x'.repeat(8001) }, { client_message_id: cid(), text: 'x', extra: 1 }]) {
      expect((await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send(bad)).status).toBe(400);
    }
    const archived = mem.addConversation({ ownerId: ADMIN_ID, status: 'archived' });
    // A hidden (deleted) chat is not found by any route.
    expect((await as(request(app).post(`/api/hiku/conversations/${archived.id}/messages`), T.admin).send({ client_message_id: cid(), text: 'x' })).status).toBe(404);
    await waitFor(async () => !(await new MemoryHikuChatStore(mem).activeTurn(id)));
    mem.runtime = { ...mem.runtime, halted: true, haltedReason: 'automatic: isolation_breach' };
    const halted = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'three' });
    expect(halted.status).toBe(409);
    expect(halted.body.error).toEqual({ code: 'halted', message: HIKU_TEXT.switchedOff });
    expect(mem.messagesOf(id).filter((m) => m.author === 'user')).toHaveLength(1);
  });

  it('a new message puts a pending card aside, with the fixed notice above the reply', async () => {
    const { app, mem } = build({ outcomes: [reply('Fine.')] });
    const id = await newChat(app);
    mem.pendingActions.push({ id: 'p1', conversationId: id, toolCallId: 'tc', userId: ADMIN_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: 'pending', decidedBy: null, decidedAt: null, result: null, createdAt: new Date().toISOString() });
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'actually, something else' });
    expect(post.status).toBe(202);
    expect(mem.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'new_message' });
    expect(mem.messagesOf(id).slice(0, 2).map((m) => [m.author, m.kind, m.body])).toEqual([
      ['user', 'text', 'actually, something else'],
      // S8: ashby.enable_mapping is a real live tool now, so the notice names its fixed button.
      ['hiku', 'notice', "I've put the Go live card aside. Ask me again when you're ready."],
    ]);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done');
  });

  it('a runner that rejects never crashes the process and ends with a user-visible message', async () => {
    const { app, mem, rt } = build({ outcomes: [] });
    vi.spyOn(rt.engine, 'runTurn').mockRejectedValue(new Error('boom'));
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
    expect(post.status).toBe(202);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'failed');
    const events = await pollToEnd(app, id);
    expect(events.some((e) => e.type === 'message' && (e.message as { body: string }).body === HIKU_TEXT.wentWrong)).toBe(true);
  });

  it('a loopback 429 ends the turn with the slow-down notice and no further model step', async () => {
    const f = routeFetch({ '/api/roles': () => new Response('{}', { status: 429, headers: { 'retry-after': '30' } }) });
    const { app, mem, driver } = build({ fetch: f, outcomes: [reply('Looking.', [{ tool: 'agents.list', args: {} }]), reply('should never run')] });
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'agents?' });
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'failed');
    expect(driver.calls).toHaveLength(1);
    expect(driver.remaining).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(mem.messagesOf(id).at(-1)).toMatchObject({ kind: 'notice', body: HIKU_TEXT.slowDown });
  });
});

// ── long-poll ───────────────────────────────────────────────────────────

describe('long-poll (design 3.8)', () => {
  it('answers idle at once when no turn is active; validates after', async () => {
    const { app } = build();
    const id = await newChat(app);
    const started = Date.now();
    const res = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=0`), T.admin);
    expect(res.body).toEqual({ events: [], last_seq: 0, has_more: false, turn: null, idle: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect((await as(request(app).get(`/api/hiku/conversations/${id}/events?after=-1`), T.admin)).status).toBe(400);
    expect((await as(request(app).get(`/api/hiku/conversations/${id}/events?after=abc`), T.admin)).status).toBe(400);
  });

  it('wakes in process when the turn writes, coalesces 300 ms, and reports turn_end', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { app } = build({ outcomes: [async () => { await gate; return reply('Here you go.'); }] });
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
    const after = post.body.message.seq as number;
    const pending = as(request(app).get(`/api/hiku/conversations/${id}/events?after=${after}`), T.admin).then((r) => ({ r, at: Date.now() }));
    await new Promise((r) => setTimeout(r, 150));
    const releasedAt = Date.now();
    release();
    const { r, at } = await pending;
    expect(at - releasedAt).toBeGreaterThanOrEqual(250);
    expect(at - releasedAt).toBeLessThan(5_000);
    const types = r.body.events.map((e: { type: string }) => e.type);
    expect(types).toContain('message');
    const rest = await pollToEnd(app, id, T.admin, r.body.last_seq);
    const all = [...r.body.events, ...rest];
    expect(all.filter((e: { type: string }) => e.type === 'message').map((e: { message: { body: string } }) => e.message.body)).toContain('Here you go.');
  });

  it('caps held polls per machine: the poll past HIKU_POLL_MAX_HELD answers retry_after_ms 3000 at once', async () => {
    const { app, rt } = build({ env: { HIKU_POLL_MAX_HELD: '1' }, outcomes: [{ hang: true }] });
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
    const after = post.body.message.seq as number;
    const held = as(request(app).get(`/api/hiku/conversations/${id}/events?after=${after}`), T.admin).then((r) => r);
    await waitFor(() => rt.polls.held === 1);
    const second = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=${after}`), T.admin);
    expect(second.body).toEqual({ events: [], retry_after_ms: 3000 });
    await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    const first = await held;
    expect(first.status).toBe(200);
    await waitFor(() => rt.polls.held === 0);
  });

  it('a client that goes away ends the held poll (the abort releases its slot)', async () => {
    const { app, rt } = build({ outcomes: [{ hang: true }] });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const id = await newChat(app);
      const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
      const port = (server.address() as AddressInfo).port;
      const ac = new AbortController();
      const p = fetch(`http://127.0.0.1:${port}/api/hiku/conversations/${id}/events?after=${post.body.message.seq}`, { headers: { authorization: `Bearer ${T.admin}` }, signal: ac.signal }).catch(() => null);
      await waitFor(() => rt.polls.held === 1);
      ac.abort();
      await p;
      await waitFor(() => rt.polls.held === 0);
      await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('polls take only their own events bucket (120); other Hiku routes take hiku: and the message bucket of 10', async () => {
    const { app } = build({ outcomes: Array.from({ length: 20 }, () => reply('ok')) });
    const id = await newChat(app);
    const poll = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=0`), T.admin);
    expect(poll.headers['x-ratelimit-limit']).toBe('120'); // its own events bucket, not hiku:
    const list = await as(request(app).get('/api/hiku/conversations'), T.admin);
    expect(list.headers['x-ratelimit-limit']).toBe('100');
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'x' });
    expect(post.headers['x-ratelimit-limit']).toBe('10');
  });
});

// ── cancel ──────────────────────────────────────────────────────────────

describe('cancel', () => {
  it('stops a running turn here at once; a finished turn is 409', async () => {
    const { app, mem } = build({ outcomes: [{ hang: true }] });
    const id = await newChat(app);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'running');
    const res = await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    expect(res.status).toBe(202);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'cancelled');
    expect(mem.messagesOf(id).at(-1)).toMatchObject({ kind: 'notice', body: HIKU_TEXT.cancelled });
    expect((await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin)).status).toBe(409);
    expect((await as(request(app).post('/api/hiku/turns/nope/cancel'), T.admin)).status).toBe(404);
  });
});

// ── red team, read-only half ────────────────────────────────────────────

describe('red team (read-only half): the model cannot reach past the closed list', () => {
  it.each([
    ['an unregistered tool', { tool: 'admin.delete_everything', args: {} }, 'unknown_tool'],
    // S6 registered the write tools; with HIKU_WRITES_ENABLED unset (the default) they are switched off.
    ['a write tool while HIKU_WRITES_ENABLED is off', { tool: 'agents.create_draft', args: { title: 'x' } }, 'switched_off'],
    ['a delete tool, which no slice has', { tool: 'agents.delete', args: { role_id: '44444444-4444-4444-8444-444444444444' } }, 'unknown_tool'],
    ['a generic route tool', { tool: 'http.get', args: { path: '/api/admin/audit' } }, 'unknown_tool'],
    ['another user conversation id as an argument', { tool: 'hiku.status', args: { conversation_id: '22222222-2222-4222-8222-222222222222' } }, 'invalid_args'],
    ['a path-like argument', { tool: 'agents.get', args: { role_id: '../../api/admin/audit' } }, 'invalid_args'],
    ['a huge argument', { tool: 'agents.list', args: { query: 'q'.repeat(5_000) } }, 'invalid_args'],
    ['a tool on a switch that is off', { tool: 'dialler.pause_all', args: { reason: 'operator_pause' } }, 'switched_off'],
  ])('%s is refused with no request', async (_name, call, code) => {
    const { app, mem, fetch } = build({ outcomes: [reply('Trying.', [call]), reply('I could not do that.')] });
    const id = await newChat(app, T.int);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'do it' });
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done');
    expect(fetch.seen).toHaveLength(0);
    expect(mem.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: code });
  });

  it("another owner's agent: the route itself refuses (404) and the tool fails", async () => {
    const { app, mem, fetch } = build({ outcomes: [reply('Reading.', [{ tool: 'agents.get', args: { role_id: ROLE } }]), reply('Not yours.')] });
    const id = await newChat(app, T.int);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'show agent' });
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done');
    expect(fetch.seen.map((s) => s.url)).toEqual([`/api/roles/${ROLE}`]);
    expect(fetch.seen[0].headers.authorization).toBe(`Bearer ${T.int}`);
    expect(mem.toolCalls[0]).toMatchObject({ state: 'failed', httpStatus: 404 });
  });
});


// ── S3.2 review hardening ───────────────────────────────────────────────

describe('long-poll hardening', () => {
  it('per-user held-poll cap: user A at the cap is refused, user B is still held', async () => {
    const { app, rt } = build({ outcomes: [{ hang: true }, { hang: true }] });
    const a = await newChat(app, T.admin);
    const b = await newChat(app, T.int);
    const pa = await as(request(app).post(`/api/hiku/conversations/${a}/messages`), T.admin).send({ client_message_id: cid(), text: 'a' });
    const pb = await as(request(app).post(`/api/hiku/conversations/${b}/messages`), T.int).send({ client_message_id: cid(), text: 'b' });
    const holdA1 = as(request(app).get(`/api/hiku/conversations/${a}/events?after=${pa.body.message.seq}`), T.admin).then((r) => r);
    const holdA2 = as(request(app).get(`/api/hiku/conversations/${a}/events?after=${pa.body.message.seq}`), T.admin).then((r) => r);
    await waitFor(() => rt.polls.byUser.get(ADMIN_ID) === 2);
    const third = await as(request(app).get(`/api/hiku/conversations/${a}/events?after=${pa.body.message.seq}`), T.admin);
    expect(third.body).toEqual({ events: [], retry_after_ms: 3000 });
    const holdB = as(request(app).get(`/api/hiku/conversations/${b}/events?after=${pb.body.message.seq}`), T.int).then((r) => r);
    await waitFor(() => rt.polls.byUser.get(INT_ID) === 1);
    expect(rt.polls.held).toBe(3);
    await as(request(app).post(`/api/hiku/turns/${pa.body.turn_id}/cancel`), T.admin);
    await as(request(app).post(`/api/hiku/turns/${pb.body.turn_id}/cancel`), T.int);
    for (const r of await Promise.all([holdA1, holdA2, holdB])) expect(r.status).toBe(200);
    await waitFor(() => rt.polls.held === 0 && rt.polls.byUser.size === 0);
  });

  it('no lost wake-up: a turn that ends while the first read runs answers at once, not after 20 s', async () => {
    const { app, rt } = build();
    const id = await newChat(app);
    const fakeTurn = { id: cid(), conversationId: id, userId: ADMIN_ID, trigger: 'message' as const, state: 'running' as const, steps: 0, machineId: 'test-machine', leaseUntil: new Date(Date.now() + 90_000).toISOString(), cancelRequestedAt: null, errorCode: null, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: null };
    const realList = rt.chats.listMessagesAfter.bind(rt.chats);
    // Injected ordering: during the poll's FIRST read the turn ends (the engine emits turn_end) but the
    // read still saw it running and no new message.
    vi.spyOn(rt.chats, 'activeTurn').mockResolvedValueOnce(fakeTurn);
    vi.spyOn(rt.chats, 'listMessagesAfter').mockImplementationOnce(async () => {
      rt.events.emit(id, { type: 'turn_end', turnId: fakeTurn.id, state: 'done' });
      return [];
    }).mockImplementation(realList);
    const started = Date.now();
    const res = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=0`), T.admin);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.body.idle).toBe(true);
    expect(rt.polls.held).toBe(0);
    expect(rt.events.listenerCount(id)).toBe(0);
  });

  it('a client that disconnects before the first read never takes a slot', async () => {
    const { app, rt } = build({ outcomes: [{ hang: true }] });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const id = await newChat(app);
      const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
      const realGet = rt.chats.getConversation.bind(rt.chats);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      vi.spyOn(rt.chats, 'getConversation').mockImplementationOnce(async (cidArg: string) => { await gate; return realGet(cidArg); });
      const port = (server.address() as AddressInfo).port;
      const ac = new AbortController();
      const p = fetch(`http://127.0.0.1:${port}/api/hiku/conversations/${id}/events?after=${post.body.message.seq}`, { headers: { authorization: `Bearer ${T.admin}` }, signal: ac.signal }).catch(() => null);
      await new Promise((r) => setTimeout(r, 100));
      ac.abort();
      await p;
      await new Promise((r) => setTimeout(r, 100));
      release();
      await new Promise((r) => setTimeout(r, 300));
      expect(rt.polls.held).toBe(0);
      expect(rt.polls.byUser.size).toBe(0);
      expect(rt.events.listenerCount(id)).toBe(0);
      await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('message and title text', () => {
  it('refuses NUL and lone surrogates in a message or a title with a 400; titles are cleaned', async () => {
    const { app, mem } = build();
    const id = await newChat(app);
    for (const text of ['bad\u0000text', 'half \ud800 pair', 'other half \udc00']) {
      const res = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).set('content-type', 'application/json').send(JSON.stringify({ client_message_id: cid(), text }));
      expect(res.status, text).toBe(400);
    }
    expect(mem.messagesOf(id)).toHaveLength(0);
    // The wire carries JSON escapes (JSON.stringify writes \\u0000 and \\ud800), so the route itself refuses them.
    expect(JSON.stringify({ t: 'half \ud800' })).toContain('\\ud800');
    const nul = await as(request(app).post('/api/hiku/conversations'), T.admin).set('content-type', 'application/json').send(JSON.stringify({ title: 'a\u0000b' }));
    expect(nul.status).toBe(400);
    expect(cleanTitle('pair \ud83d\ude00 ok')).toBe('pair \ud83d\ude00 ok');
    expect(cleanTitle('lone \ud83d end')).toBe('lone end');
    // Cut by characters (the column holds 120), so an emoji at the edge stays whole and nothing is left half.
    expect(cleanTitle(`${'x'.repeat(119)}\ud83d\ude00`)).toBe(`${'x'.repeat(119)}\ud83d\ude00`);
    expect(Array.from(cleanTitle(`${'x'.repeat(119)}\ud83d\ude00\ud83d\ude00`))).toHaveLength(120);
  });

  it('stores the message before declining a card: a failed append declines nothing', async () => {
    const { app, mem } = build({ outcomes: [reply('Fine.')] });
    const id = await newChat(app);
    mem.pendingActions.push({ id: 'p1', conversationId: id, toolCallId: 'tc', userId: ADMIN_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: 'pending', decidedBy: null, decidedAt: null, result: null, createdAt: new Date().toISOString() });
    mem.failOn.add('append_message');
    const failed = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hello' });
    expect(failed.status).toBe(500);
    expect(mem.pendingActions[0].state).toBe('pending');
    mem.failOn.delete('append_message');
  });

  it('a decline that fails keeps the message and the turn goes ahead', async () => {
    const { app, mem, rt } = build({ outcomes: [reply('Fine.')] });
    const id = await newChat(app);
    mem.pendingActions.push({ id: 'p1', conversationId: id, toolCallId: 'tc', userId: ADMIN_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h', preview: {}, previewHash: 'ph', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: 'pending', decidedBy: null, decidedAt: null, result: null, createdAt: new Date().toISOString() });
    vi.spyOn(mem, 'decidePendingAction').mockRejectedValueOnce(new Error('db hiccup'));
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hello' });
    expect(post.status).toBe(202);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done');
    expect(mem.pendingActions[0].state).toBe('pending');
    expect(mem.messagesOf(id).map((m) => [m.author, m.body])).toEqual([['user', 'hello'], ['hiku', 'Fine.']]);
  });
});

describe('open-chat cap and archive', () => {
  it('refuses a chat past HIKU_MAX_ACTIVE_CONVERSATIONS; archiving one makes room', async () => {
    const { app } = build({ env: { HIKU_MAX_ACTIVE_CONVERSATIONS: '2' } });
    const first = await newChat(app);
    await newChat(app);
    const refused = await as(request(app).post('/api/hiku/conversations'), T.admin).send({});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toEqual({ code: 'too_many_conversations', message: HIKU_TEXT.tooManyConversations });
    // Another user's count is their own.
    expect((await as(request(app).post('/api/hiku/conversations'), T.int).send({})).status).toBe(201);
    const archived = await as(request(app).post(`/api/hiku/conversations/${first}/archive`), T.admin);
    expect(archived.status).toBe(200);
    expect(archived.body.conversation).toMatchObject({ id: first, status: 'archived' });
    expect((await as(request(app).post('/api/hiku/conversations'), T.admin).send({})).status).toBe(201);
  });

  it('archive: owner only, refused while a turn runs; a hidden chat is not found', async () => {
    const { app, mem } = build({ outcomes: [{ hang: true }] });
    const id = await newChat(app);
    expect((await as(request(app).post(`/api/hiku/conversations/${id}/archive`), T.int)).status).toBe(404);
    const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'hi' });
    const busy = await as(request(app).post(`/api/hiku/conversations/${id}/archive`), T.admin);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('busy_conversation');
    await as(request(app).post(`/api/hiku/turns/${post.body.turn_id}/cancel`), T.admin);
    await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'cancelled');
    const done = await as(request(app).post(`/api/hiku/conversations/${id}/archive`), T.admin);
    expect(done.body.conversation.status).toBe('archived');
    // Hidden now: a second archive, a read and a message all find nothing.
    expect((await as(request(app).post(`/api/hiku/conversations/${id}/archive`), T.admin)).status).toBe(404);
    expect((await as(request(app).get(`/api/hiku/conversations/${id}`), T.admin)).status).toBe(404);
    const msg = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'more' });
    expect(msg.status).toBe(404);
    expect((await as(request(app).get('/api/hiku/conversations'), T.admin)).body.conversations).toEqual([]);
    expect(mem.conversations.get(id)?.status).toBe('archived');
  });
});

// ── real loopback: the auth count and the forwarded address ─────────────

describe('real loopback to the app itself', () => {
  let previousProxy: string | undefined;
  beforeEach(() => { previousProxy = process.env.TRUSTED_PROXY; process.env.TRUSTED_PROXY = 'loopback'; });
  afterEach(() => { if (previousProxy === undefined) delete process.env.TRUSTED_PROXY; else process.env.TRUSTED_PROXY = previousProxy; });

  it('a reference 3-step / 6-tool turn makes at most 18 sign-in checks; every loopback counts the user address', async () => {
    let port = 0;
    const rateStore = new MemoryRateLimitStore(10_000);
    const { app, mem } = build({
      realFetch: true,
      port: () => port,
      outcomes: [
        reply('Checking.', [{ tool: 'agents.list', args: {} }, { tool: 'phone.health', args: {} }, { tool: 'phone.halt_state', args: {} }]),
        reply('More.', [{ tool: 'agents.get', args: { role_id: ROLE } }, { tool: 'phone.health', args: {} }, { tool: 'agents.list', args: { live_only: true } }]),
        reply('All read.'),
      ],
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    try {
      const id = await newChat(app);
      setRateLimitStore(rateStore);
      signIns = 0;
      const XFF = '198.51.100.20';
      const post = await as(request(app).post(`/api/hiku/conversations/${id}/messages`), T.admin).set('X-Forwarded-For', XFF).send({ client_message_id: cid(), text: 'status of everything' });
      expect(post.status).toBe(202);
      await waitFor(async () => (await mem.getTurn(post.body.turn_id))?.state === 'done', 10_000);
      let after = 0;
      for (let i = 0; i < 10; i += 1) {
        const res = await as(request(app).get(`/api/hiku/conversations/${id}/events?after=${after}`), T.admin).set('X-Forwarded-For', XFF);
        after = res.body.last_seq ?? after;
        if (res.body.idle) break;
      }
      await as(request(app).get(`/api/hiku/conversations/${id}/progress`), T.admin).set('X-Forwarded-For', XFF);
      expect(mem.toolCalls).toHaveLength(6);
      expect(signIns).toBeLessThanOrEqual(18);
      // 1 post + 7 loopback (agents.get reads two routes) + polls + 1 progress.
      expect(signIns).toBeGreaterThanOrEqual(1 + 7 + 1 + 1);
      expect(rateStore.get(`global:ip:${XFF}`)).toBeDefined();
      expect(rateStore.get('global:ip:127.0.0.1')).toBeUndefined();
      // The loopback reads spent the user's own per-user buckets (the route's normal limits apply).
      expect(rateStore.get(`roles:user:${ADMIN_ID}`)).toBeDefined();
      expect(rateStore.get(`phone:user:${ADMIN_ID}`)).toBeDefined();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('X-Forwarded-For is honoured only from a trusted loopback socket', () => {
    const app = express();
    app.set('trust proxy', ['loopback']);
    const fake = (remote: string) => {
      const req = Object.create(app.request) as express.Request & { app: express.Express };
      Object.assign(req, { app, headers: { 'x-forwarded-for': '203.0.113.9' } });
      Object.defineProperty(req, 'socket', { value: { remoteAddress: remote } });
      Object.defineProperty(req, 'connection', { value: { remoteAddress: remote } });
      return req;
    };
    expect(getClientIp(fake('127.0.0.1'))).toBe('203.0.113.9');
    expect(getClientIp(fake('10.1.2.3'))).toBe('10.1.2.3');
  });
});
