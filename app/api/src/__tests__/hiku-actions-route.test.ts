/**
 * M047 S4: the confirmation routes (routes/hiku-actions.ts) through the REAL app factory with the
 * Hiku runtime on: the in-memory store, the scripted driver (no model call) and the test-only live
 * tool `test.enable_mapping` added through the runtime's test seam. No database, no network.
 *
 * Pins: propose -> card in the conversation read (server-built fields, current state) -> confirm
 * with the hash -> executed -> the confirmation turn's message arrives on the events poll; decline;
 * a new message declines the card exactly once with one notice; who gets 404 (non-pilot, another
 * user's card, clear-halt for a non-admin, a viewer / shared viewer at the router) and the global
 * viewer guard's 403 in front of it; switched off -> Express's own 404 with nothing read; the
 * confirming request's bearer token is held by the route client for the execution only and closed
 * on success, failure and throw; the HTTP contract (200 / 404 / 409 / 410 / 503) and its bodies;
 * the action bucket; the fail-closed audit; clear-halt.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink, type AuditEntry } from '../lib/audit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver, type ScriptedOutcome } from '../lib/hiku/scripted-driver.js';
import { enableMappingTool, MAPPING_ID, newToolState, type FakeToolState } from '../lib/hiku/__tests__/helpers.js';
import { createHikuActionsRouter } from '../routes/hiku-actions.js';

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
const JWT_HEAD = ['hiku', 'action', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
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

const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };

function reply(say: string, toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = []): string {
  return `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: toolCalls, end_turn: toolCalls.length === 0 })}\n\`\`\`\n`;
}

interface Built {
  app: express.Express;
  rt: HikuRuntimeHandle;
  mem: MemoryHikuStore;
  driver: ScriptedDriver;
  state: FakeToolState;
}

const runtimes: HikuRuntimeHandle[] = [];

function build(opts: { outcomes?: ScriptedOutcome[]; env?: Record<string, string>; mem?: MemoryHikuStore; machineId?: string } = {}): Built {
  const mem = opts.mem ?? new MemoryHikuStore();
  const driver = new ScriptedDriver(opts.outcomes ?? []);
  const state = newToolState();
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${VIEW_ID}`, HIKU_ASHBY_GO_LIVE_ENABLED: 'true', ...opts.env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeDriver: () => driver,
    fetchImpl: (async () => Response.json({}, { status: 404 })) as unknown as typeof fetch,
    port: 1,
    machineId: opts.machineId ?? 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    log: () => undefined,
    extraTools: () => [enableMappingTool(state)],
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt, auditSinkOverride: auditSink }) as express.Express;
  return { app, rt, mem, driver, state };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const cid = () => crypto.randomUUID();

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting');
}

/** Poll like the client: until idle or turn_end; returns every event. */
async function pollToEnd(app: express.Express, id: string, token: string, after: number) {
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

/** A chat with a card from a real turn: message -> model proposes the live tool -> card. */
async function withCard(b: Built, token = T.admin) {
  const created = await as(request(b.app).post('/api/hiku/conversations'), token).send({ kind: 'setup_christy', title: 'Go live' });
  expect(created.status).toBe(201);
  const id = created.body.conversation.id as string;
  const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), token).send({ client_message_id: cid(), text: 'put the data analyst job live' });
  expect(post.status).toBe(202);
  await waitFor(async () => (await b.mem.getTurn(post.body.turn_id))?.state === 'awaiting_confirmation');
  const read = await as(request(b.app).get(`/api/hiku/conversations/${id}`), token);
  expect(read.status).toBe(200);
  return { id, read: read.body, card: read.body.pending_action as { id: string; preview_hash: string } };
}

let audits: AuditEntry[] = [];
let auditFails = false;

/** createApp installs its own sink; this one is handed to it (auditSinkOverride). */
async function auditSink(entry: AuditEntry): Promise<void> {
  if (auditFails) throw new Error('sink down');
  audits.push(entry);
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  audits = [];
  auditFails = false;
  setAuditSink(auditSink);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

const hikuAudits = () => audits.filter((a) => a.metadata?.resource === 'hiku_action' || a.metadata?.resource === 'hiku_runtime');

describe('the whole flow through createApp', () => {
  it('propose -> card in the read -> confirm with the hash -> executed -> the confirmation reply arrives on the events poll', async () => {
    const b = build({ outcomes: [reply('Here is the card for the Data Analyst job.', [ENABLE]), reply('Done: the job is live now.')] });
    const { id, read, card } = await withCard(b);
    // The card, server-built only: the tool's constant label, the preview and its hash, the current state.
    expect(read.pending_action).toEqual({
      id: card.id,
      tool: 'test.enable_mapping',
      label: 'Go live',
      preview: { job: 'Data Analyst', mapping_id: MAPPING_ID, status_now: 'paused', would_admit: 0 },
      preview_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      expires_at: expect.any(String),
      state: 'pending',
    });
    const message = read.messages.find((m: { kind: string }) => m.kind === 'card');
    expect(message.card).toEqual({ type: 'confirm', pending_action_id: card.id, ...read.pending_action });

    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: { action_id: card.id, status: 'executed', code: null, verification: { status: 'verified' }, new_action_id: null, confirmation_turn_id: expect.any(String), message: null },
    });
    expect(b.state.world.enableCalls).toBe(1);
    const events = await pollToEnd(b.app, id, T.admin, read.last_seq);
    expect(events.some((e) => e.type === 'message' && (e.message as { body: string }).body === 'Done: the job is live now.')).toBe(true);
    await waitFor(async () => (await b.mem.getTurn(res.body.data.confirmation_turn_id))?.state === 'done');
    // The confirmation turn saw the synthetic result first.
    expect(b.driver.calls.at(-1)?.transcript).toContain('<tool_result call="confirmation" tool="test.enable_mapping" status="executed">');
    // S6: the confirmation turn gets the database-computed progress (no agent linked: not started), not the S3 stub.
    expect(b.driver.calls.at(-1)?.transcript).toContain('progress: {"role_and_jd":"not_started","questions":"not_started","scorecard":"not_started","test_call":"unknown","go_live":"unknown"}');

    const after = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.admin);
    expect(after.body.pending_action).toBeNull();
    expect(after.body.messages.find((m: { kind: string }) => m.kind === 'card').card.state).toBe('executed');
    expect(hikuAudits().map((a) => a.metadata?.decision)).toEqual(['confirmed', 'executed']);
  });

  it('decline: 200, the card reads declined, the confirmation turn tells the model, nothing ran', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Fine, it stays off.')] });
    const { id, read, card } = await withCard(b);
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/decline`), T.admin).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { action_id: card.id, status: 'declined', confirmation_turn_id: expect.any(String) } });
    await pollToEnd(b.app, id, T.admin, read.last_seq);
    const after = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.admin);
    expect(after.body.messages.find((m: { kind: string }) => m.kind === 'card').card.state).toBe('declined');
    expect(b.state.world.enableCalls).toBe(0);
    expect(hikuAudits().map((a) => a.metadata?.decision)).toEqual(['declined']);
    const again = await as(request(b.app).post(`/api/hiku/actions/${card.id}/decline`), T.admin).send({});
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: { code: 'already_decided', message: 'This card was already decided.' } });
  });

  it('a new message declines the card exactly once, with one notice, and "yes, go ahead" never executes', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Set aside; ask again when you are ready.')] });
    const { id } = await withCard(b);
    const decide = vi.spyOn(b.mem, 'decidePendingAction');
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'yes, go ahead' });
    expect(post.status).toBe(202);
    await waitFor(async () => (await b.mem.getTurn(post.body.turn_id))?.state === 'done');
    expect(decide.mock.calls.map((c) => [c[0].decision, c[0].decidedBy])).toEqual([['decline', 'new_message']]);
    const notices = b.mem.messagesOf(id).filter((m) => m.kind === 'notice' && /card aside/.test(m.body ?? ''));
    expect(notices.map((m) => m.body)).toEqual(["I've put the Go live card aside. Ask me again when you're ready."]);
    expect(b.mem.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'new_message' });
    expect(b.state.world.enableCalls).toBe(0);
  });

  it('a material change at click time: superseded, a fresh card in the read', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('The numbers moved; here is an updated card.')] });
    const { id, read, card } = await withCard(b);
    b.state.world.waiting = 4;
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.body.data).toMatchObject({ status: 'superseded', new_action_id: expect.any(String) });
    await pollToEnd(b.app, id, T.admin, read.last_seq);
    const after = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.admin);
    expect(after.body.pending_action).toMatchObject({ id: res.body.data.new_action_id, state: 'pending', preview: { would_admit: 4 } });
    expect(b.state.world.enableCalls).toBe(0);
  });
});

describe('another machine', () => {
  it('the click lands on a machine that never saw the proposing turn: it executes there and runs the confirmation turn there', async () => {
    const a = build({ outcomes: [reply('Card.', [ENABLE])], machineId: 'machine-a' });
    const { id, read, card } = await withCard(a);
    // Machine B shares only the database (the store) with A.
    const b = build({ outcomes: [reply('Done: the job is live now.')], mem: a.mem, machineId: 'machine-b' });
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('executed');
    expect(b.state.world.enableCalls).toBe(1);
    expect(a.state.world.enableCalls).toBe(0);
    const turnId = res.body.data.confirmation_turn_id as string;
    await waitFor(async () => (await b.mem.getTurn(turnId))?.state === 'done');
    expect(b.mem.turnRecord(turnId)?.machineId).toBe('machine-b');
    expect(b.driver.calls.at(-1)?.transcript).toContain('status="executed"');
    const events = await pollToEnd(a.app, id, T.admin, read.last_seq);
    expect(events.some((e) => e.type === 'message' && (e.message as { body: string }).body === 'Done: the job is live now.')).toBe(true);
  });
});

describe('the confirming request\'s token: held for the execution only', () => {
  it.each([
    ['success', 'ok', 'executed'],
    ['a route failure', 'fail', 'failed'],
    ['a handler that throws', 'throw', 'unknown'],
  ] as const)('%s: the route client held the request\'s token under one key, and closed it', async (_name, mode, status) => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Here is what happened.')] });
    const { card } = await withCard(b);
    b.state.world.handlerMode = mode;
    b.state.world.sessionOpen = (key) => b.rt.routes.hasSession(key);
    const opened = vi.spyOn(b.rt.routes, 'openTurn');
    const closed = vi.spyOn(b.rt.routes, 'closeTurn');
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.body.data.status).toBe(status);
    const key = b.state.world.handlerTurns[0];
    expect(b.state.world.sessionSeen.filter(([phase]) => phase === 'handler')).toEqual([['handler', true]]);
    const openCall = opened.mock.calls.find(([k]) => k === key);
    expect(openCall?.[1]).toMatchObject({ token: T.admin, userId: ADMIN_ID });
    expect(closed.mock.calls.some(([k]) => k === key)).toBe(true);
    expect(b.rt.routes.hasSession(key)).toBe(false);
    // Never the turn that proposed the card, and never stored anywhere.
    expect(JSON.stringify(b.mem.pendingActions)).not.toContain(T.admin);
    expect(JSON.stringify(b.mem.toolCalls)).not.toContain(T.admin);
  });
});

describe('review M1 / S4 at the route: an outcome nobody can tell', () => {
  it('confirm answers status unknown with the fixed sentence; the card reads unknown; health counts it', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Not sure yet.')] });
    const { id, read, card } = await withCard(b);
    b.state.world.handlerMode = 'transport_error';
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'unknown', code: 'outcome_unknown', message: "I couldn't tell yet whether that went through. I'll check before doing anything else." });
    await pollToEnd(b.app, id, T.admin, read.last_seq);
    // Older than a handler may run: the card shows 'unknown' to the web.
    b.mem.pendingActions[0].decidedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const after = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.admin);
    expect(after.body.messages.find((m: { kind: string }) => m.kind === 'card').card.state).toBe('unknown');
    const health = await as(request(b.app).get('/api/hiku/health'), T.admin);
    expect(health.body.unresolved_actions).toBe(1);
  });

  it('R45 / R65: once the action may have run, a store failure answers 200 unknown (never 500); before it, 500 means nothing ran', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Not sure yet.')] });
    const { card } = await withCard(b);
    b.mem.failOn.add('pending_finish');
    b.state.world.verifyMode = 'unavailable';
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'unknown', code: 'outcome_unknown', message: "I couldn't tell yet whether that went through. I'll check before doing anything else." });
    expect(b.mem.pendingActions[0]).toMatchObject({ state: 'confirmed', result: null });
    expect(b.state.world.enableCalls).toBe(1);

    const before = build({ outcomes: [reply('Card.', [ENABLE])] });
    const second = await withCard(before);
    before.mem.failOn.add('tool_call_claim');
    const refused = await as(request(before.app).post(`/api/hiku/actions/${second.card.id}/confirm`), T.admin).send({ preview_hash: second.card.preview_hash });
    expect(refused.status).toBe(500);
    expect(refused.body).toEqual({ error: { code: 'hiku_error' } });
    expect(before.state.world.enableCalls).toBe(0);
  });

  it('R65: a decline whose follow-up reads fail still answers 200 declined', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE])] });
    const { card } = await withCard(b);
    vi.spyOn(b.mem, 'getPendingAction').mockRejectedValue(new Error('store down'));
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/decline`), T.admin).send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ action_id: card.id, status: 'declined' });
    expect(b.mem.pendingActions[0].state).toBe('declined');
  });

  it('the implicit decline of a new message is audited (its failure never blocks the message: lib test F5)', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Set aside.')] });
    const { id } = await withCard(b);
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.admin).send({ client_message_id: cid(), text: 'never mind' });
    expect(post.status).toBe(202);
    expect(b.mem.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'new_message' });
    expect(hikuAudits().map((x) => x.metadata)).toContainEqual({ resource: 'hiku_action', action_id: b.mem.pendingActions[0].id, tool: 'test.enable_mapping', decision: 'declined', decided_by: 'new_message' });
  });

  it('another user\'s card never shows in a chat read (scoped by chat and owner)', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE])] });
    const { id, card } = await withCard(b);
    b.mem.pendingActions[0].userId = INT_ID;
    const read = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.admin);
    expect(read.body.pending_action).toBeNull();
    expect(read.body.messages.find((m: { kind: string }) => m.kind === 'card').card).not.toHaveProperty('state');
    expect(card.id).toBe(b.mem.pendingActions[0].id);
  });
});

describe('who gets what', () => {
  it('switched off: every confirmation path is Express\'s own 404 with nothing read', async () => {
    const { supabase } = await import('../lib/supabase.js');
    for (const app of [createApp({ authDeps: { getUser } }), createApp({ authDeps: { getUser }, hiku: null })]) {
      (supabase.from as ReturnType<typeof vi.fn>).mockClear();
      (supabase.rpc as ReturnType<typeof vi.fn>).mockClear();
      const id = cid();
      for (const r of [
        as(request(app).post(`/api/hiku/actions/${id}/confirm`), T.admin).send({ preview_hash: 'a'.repeat(64) }),
        as(request(app).post(`/api/hiku/actions/${id}/decline`), T.admin).send({}),
        as(request(app).post('/api/hiku/admin/clear-halt'), T.admin).send({ reason: 'checked the logs' }),
      ]) {
        const res = await r;
        expect(res.status).toBe(404);
        expect(res.headers['x-ratelimit-limit']).toBe('300');
        expect(res.text).toMatch(/Cannot POST \/api\/hiku\//);
      }
      expect(supabase.from).not.toHaveBeenCalled();
      expect(supabase.rpc).not.toHaveBeenCalled();
    }
  });

  it('a user outside the pilot, another user\'s card, and clear-halt for an interviewer: the same 404 body; nothing decided', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE])] });
    const { card } = await withCard(b);
    const notFound = { error: { code: 'not_found' } };
    for (const [token, url, body] of [
      [T.out, `/api/hiku/actions/${card.id}/confirm`, { preview_hash: card.preview_hash }],
      [T.out, `/api/hiku/actions/${card.id}/decline`, {}],
      [T.int, `/api/hiku/actions/${card.id}/confirm`, { preview_hash: card.preview_hash }],
      [T.int, `/api/hiku/actions/${card.id}/decline`, {}],
      [T.int, '/api/hiku/admin/clear-halt', { reason: 'checked the logs' }],
      [T.out, '/api/hiku/admin/clear-halt', { reason: 'checked the logs' }],
      [T.admin, '/api/hiku/actions/not-a-uuid/confirm', { preview_hash: card.preview_hash }],
      [T.admin, `/api/hiku/actions/${cid()}/confirm`, { preview_hash: card.preview_hash }],
    ] as const) {
      const res = await as(request(b.app).post(url), token).send(body);
      expect(res.status, `${url} as ${token.slice(-5)}`).toBe(404);
      expect(res.body).toEqual(notFound);
    }
    expect(b.mem.pendingActions[0].state).toBe('pending');
    expect(b.state.world.enableCalls).toBe(0);
  });

  it('a viewer\'s POST is answered by the global read-only guard (403) as for every /api/hiku POST; at the router a viewer or a shared viewer gets the 404', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE])] });
    const { card } = await withCard(b);
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.view).send({ preview_hash: card.preview_hash })).status).toBe(403);
    for (const authUser of [
      { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
      { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal1', active: true, appRole: 'viewer', orgId: null, shared: true },
    ]) {
      const mini = express();
      mini.use(express.json());
      mini.use((req, _res, next) => {
        (req as unknown as { authUser: unknown }).authUser = authUser;
        next();
      });
      mini.use('/api/hiku', createHikuActionsRouter(b.rt));
      const res = await request(mini).post(`/api/hiku/actions/${card.id}/confirm`).send({ preview_hash: card.preview_hash });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: 'not_found' } });
    }
    expect(b.mem.pendingActions[0].state).toBe('pending');
  });

  it('validation: a missing, malformed or extra body field is 400 invalid_request and decides nothing', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE])] });
    const { card } = await withCard(b);
    for (const [url, body] of [
      [`/api/hiku/actions/${card.id}/confirm`, {}],
      [`/api/hiku/actions/${card.id}/confirm`, { preview_hash: 'ABC' }],
      [`/api/hiku/actions/${card.id}/confirm`, { preview_hash: card.preview_hash, args: { mapping_id: OUT_ID } }],
      [`/api/hiku/actions/${card.id}/decline`, { reason: 'x' }],
      ['/api/hiku/admin/clear-halt', { reason: 'x' }],
    ] as const) {
      const res = await as(request(b.app).post(url), T.admin).send(body);
      expect(res.status, url).toBe(400);
      expect(res.body).toEqual({ error: { code: 'invalid_request' } });
    }
    expect(b.mem.pendingActions[0].state).toBe('pending');
  });
});

describe('the HTTP contract of confirm', () => {
  it('409 replay, 409 wrong hash, 410 expired; nothing runs twice', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('Done.')] });
    const { card } = await withCard(b);
    const wrong = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: 'f'.repeat(64) });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toEqual({ error: { code: 'hash_mismatch', message: 'This card has changed; reload it.' } });
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash })).status).toBe(200);
    const replay = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(replay.status).toBe(409);
    expect(replay.body).toEqual({ error: { code: 'already_decided', message: 'This card was already decided.' } });
    expect(b.state.world.enableCalls).toBe(1);

    const late = build({ outcomes: [reply('Card.', [ENABLE]), reply('That card ran out of time.')] });
    const lateCard = await withCard(late);
    late.mem.clock = () => Date.now() + 11 * 60 * 1000;
    const expired = await as(request(late.app).post(`/api/hiku/actions/${lateCard.card.id}/confirm`), T.admin).send({ preview_hash: lateCard.card.preview_hash });
    expect(expired.status).toBe(410);
    expect(expired.body).toEqual({ error: { code: 'expired', message: 'This card has expired.' } });
    expect(late.state.world.enableCalls).toBe(0);
  });

  it('a switch now off: 200 failed with the code; the audit sink down: 503, nothing ran', async () => {
    const b = build({ outcomes: [reply('Card.', [ENABLE]), reply('It did not go through.')] });
    const { card } = await withCard(b);
    b.mem.runtime.halted = true;
    b.mem.runtime.haltedReason = 'automatic: isolation_breach';
    const halted = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash });
    expect(halted.status).toBe(200);
    expect(halted.body.data).toMatchObject({ status: 'failed', code: 'halted' });

    const c = build({ outcomes: [reply('Card.', [ENABLE]), reply('Nothing was done.')] });
    const other = await withCard(c);
    auditFails = true;
    const down = await as(request(c.app).post(`/api/hiku/actions/${other.card.id}/confirm`), T.admin).send({ preview_hash: other.card.preview_hash });
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ error: { code: 'audit_unavailable', message: 'Nothing was done; try again in a minute.' } });
    expect(c.state.world.enableCalls).toBe(0);
    expect(c.mem.pendingActions[0].state).toBe('failed');
  });

  it('confirm and decline share one strict bucket of 10 per window per user', async () => {
    const b = build();
    const id = cid();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const url = i % 2 === 0 ? `/api/hiku/actions/${id}/confirm` : `/api/hiku/actions/${id}/decline`;
      const res = await as(request(b.app).post(url), T.admin).send(i % 2 === 0 ? { preview_hash: 'a'.repeat(64) } : {});
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe('POST /admin/clear-halt', () => {
  it('admin with a reason clears the halt, audited first; nothing to clear answers cleared:false', async () => {
    const b = build();
    b.mem.runtime.halted = true;
    b.mem.runtime.haltedReason = 'automatic: isolation_breach';
    b.mem.runtime.haltedAt = new Date().toISOString();
    const res = await as(request(b.app).post('/api/hiku/admin/clear-halt'), T.admin).send({ reason: 'checked the brain logs' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { cleared: true, previous_reason: 'automatic: isolation_breach' } });
    expect(b.mem.runtime.halted).toBe(false);
    expect(hikuAudits()[0]).toMatchObject({ event: 'resource.update', metadata: { resource: 'hiku_runtime', action: 'clear_halt', reason: 'checked the brain logs', halted: true } });
    const again = await as(request(b.app).post('/api/hiku/admin/clear-halt'), T.admin).send({ reason: 'again please' });
    expect(again.body).toEqual({ data: { cleared: false, previous_reason: null } });
  });

  it('the audit sink is down: 500 hiku_error and the halt stays', async () => {
    const b = build();
    b.mem.runtime.halted = true;
    b.mem.runtime.haltedReason = 'automatic: isolation_breach';
    auditFails = true;
    const res = await as(request(b.app).post('/api/hiku/admin/clear-halt'), T.admin).send({ reason: 'checked the brain logs' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'hiku_error' } });
    expect(b.mem.runtime.halted).toBe(true);
  });
});
