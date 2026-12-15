/**
 * M047 S10: dialler control (lib/hiku/tools/dialler-tools.ts) end to end, through the REAL app
 * factory with the Hiku runtime on: the in-memory store, the scripted driver (no model call), and a
 * REAL loopback to a fake of the wrapped phone routes (an HTTP server on 127.0.0.1 that answers
 * /api/phone/health, /halt-state, /halt and /halt/clear, checks the bearer and the admin-only role,
 * and records every request). No database, no phone system, no model.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { HIKU_DIALLER_LINES, HIKU_DIALLER_TEXT } from '../lib/hiku/dialler-messages.js';
import { HIKU_GUARD_TEXT } from '../lib/hiku/messages.js';
import { resetReconcileBackoff } from '../lib/hiku/confirm.js';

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
// Built at run time from plain words (R44): never a token-shaped literal.
const BEARER = ['hiku', 'dialler', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_ADMIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VIEW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const users: Record<string, AuthUser> = {
  [`${BEARER}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${BEARER}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${BEARER}-other`]: { id: OTHER_ADMIN_ID, email: `other${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${BEARER}-view`]: { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
};
const T = { admin: `${BEARER}-admin`, int: `${BEARER}-int`, other: `${BEARER}-other`, view: `${BEARER}-view` };

const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

const ORDER = ['operator_pause', 'cost_control', 'provider_incident', 'legal_hold', 'emergency_stop'];
type WriteMode = 'ok' | 'noop' | 'apply_then_500' | 'noapply_500' | 'apply_then_hang' | 'noapply_destroy' | 'c409';
interface Seen { method: string; path: string; body: unknown; token: string | null }

class FakePhone {
  server: http.Server;
  port = 0;
  seen: Seen[] = [];
  writeMode: WriteMode = 'ok';
  failHaltStateAfterWrite = false;
  wrote = false;
  enabled = true;
  halted = false;
  reason: string | null = null;
  live = 2;
  states: Record<string, number> = { eligible: 3, awaiting_retry: 1, scheduled: 1, reconnecting: 0, in_call: 2, completed: 40 };
  openNow = true;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  writes(): Seen[] {
    return this.seen.filter((s) => s.method === 'POST');
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  }

  private admission() {
    return { control_present: true, halted: this.halted, halt_reason: this.halted ? this.reason : null };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text ? JSON.parse(text) : undefined;
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const method = req.method ?? 'GET';
    this.seen.push({ method, path, body, token });
    const user = token ? users[token] : undefined;
    if (!user) return this.json(res, 401, { error: 'unauthorized' });
    if (user.appRole !== 'admin' && user.appRole !== 'interviewer') return this.json(res, 403, { error: 'forbidden' });
    if (method === 'GET' && path === '/api/phone/health') {
      if (!this.enabled) return this.json(res, 200, { ok: true, enabled: false, status: 'disabled', admission: null, window: { open_now: null } });
      return this.json(res, 200, {
        ok: true, enabled: true, status: 'ok', reasons: [], admission: this.admission(),
        window: { open_ist: '09:00', close_ist: '21:00', open_now: this.openNow },
        concurrency: { live: this.live, live_with_unexpired_lease: this.live, max_concurrent: 10 },
        engagements_by_state: this.states,
      });
    }
    if (method === 'GET' && path === '/api/phone/halt-state') {
      if (this.failHaltStateAfterWrite && this.wrote) return this.json(res, 500, { ok: false, error: 'phone_read_error' });
      return this.json(res, 200, { ok: true, enabled: this.enabled, admission: this.enabled ? this.admission() : null });
    }
    if (user.appRole !== 'admin') return this.json(res, 403, { error: 'forbidden' });
    if (method === 'POST' && path === '/api/phone/halt') {
      const wanted = String(body?.reason);
      return this.write(req, res, () => {
        if (!this.halted) {
          this.halted = true;
          this.reason = wanted;
        } else if (ORDER.indexOf(wanted) > ORDER.indexOf(this.reason ?? '')) {
          this.reason = wanted;
        }
      }, () => ({ ok: true, halted: true, already_halted: false, reason: this.reason ?? wanted, requested_reason: wanted }));
    }
    if (method === 'POST' && path === '/api/phone/halt/clear') {
      if (this.halted && this.reason !== body?.reason) return this.json(res, 409, { ok: false, error: 'halt_reason_mismatch' });
      return this.write(req, res, () => {
        this.halted = false;
        this.reason = null;
      }, () => ({ ok: true, halted: false, was_halted: true, previous_reason: body?.reason }));
    }
    return this.json(res, 404, { error: 'not_found' });
  }

  private write(req: http.IncomingMessage, res: http.ServerResponse, apply: () => void, answer: () => unknown): void {
    this.wrote = true;
    switch (this.writeMode) {
      case 'ok':
        apply();
        return this.json(res, 200, answer());
      case 'noop':
        return this.json(res, 200, answer());
      case 'apply_then_500':
        apply();
        return this.json(res, 500, { ok: false, error: 'phone_action_error' });
      case 'noapply_500':
        return this.json(res, 500, { ok: false, error: 'phone_action_error' });
      case 'apply_then_hang': {
        apply();
        const t = setTimeout(() => {
          this.timers.delete(t);
          try {
            this.json(res, 200, answer());
          } catch {
            // the caller stopped waiting
          }
        }, 1_500);
        this.timers.add(t);
        return;
      }
      case 'noapply_destroy':
        req.socket.destroy();
        return;
      case 'c409':
        return this.json(res, 409, { ok: false, error: 'phone_halt_conflict' });
    }
  }
}

function reply(say: string, toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = []): string {
  return `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: toolCalls, end_turn: toolCalls.length === 0 })}\n\`\`\`\n`;
}

interface Built { app: express.Express; rt: HikuRuntimeHandle; mem: MemoryHikuStore; driver: ScriptedDriver }

const runtimes: HikuRuntimeHandle[] = [];
let fake: FakePhone;
let audits: AuditEntry[] = [];
async function auditSink(entry: AuditEntry): Promise<void> {
  audits.push(entry);
}

const ON = { HIKU_DIALLER_CONTROL_ENABLED: 'true', HIKU_DIALLER_RESUME_ENABLED: 'true' };

function build(opts: { outcomes?: ScriptedOutcome[]; env?: Record<string, string>; mem?: MemoryHikuStore; machineId?: string } = {}): Built {
  const mem = opts.mem ?? new MemoryHikuStore();
  const driver = new ScriptedDriver(opts.outcomes ?? []);
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${OTHER_ADMIN_ID},${VIEW_ID}`, HIKU_TOOL_TIMEOUT_MS: '1000', ...ON, ...opts.env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeDriver: () => driver,
    port: () => fake.port,
    machineId: opts.machineId ?? 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt, auditSinkOverride: auditSink }) as express.Express;
  return { app, rt, mem, driver };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const cid = () => crypto.randomUUID();
const FINAL = new Set(['awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled']);

async function waitFor(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting');
}

async function newChat(b: Built, token = T.admin): Promise<string> {
  const created = await as(request(b.app).post('/api/hiku/conversations'), token).send({ kind: 'setup_christy', title: 'Dialler' });
  expect(created.status).toBe(201);
  return created.body.conversation.id as string;
}

async function send(b: Built, id: string, text: string, token = T.admin): Promise<string> {
  const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), token).send({ client_message_id: cid(), text });
  expect(post.status).toBe(202);
  const turnId = post.body.turn_id as string;
  await waitFor(async () => FINAL.has((await b.mem.getTurn(turnId))?.state ?? ''));
  return turnId;
}

async function readChat(b: Built, id: string, token = T.admin) {
  const read = await as(request(b.app).get(`/api/hiku/conversations/${id}`), token);
  expect(read.status).toBe(200);
  return read.body as { messages: Array<{ kind: string; body: string | null; card: Record<string, unknown> | null }>; pending_action: { id: string; preview_hash: string; preview: Record<string, unknown>; label: string } | null };
}

async function withCard(b: Built, token = T.admin) {
  const id = await newChat(b, token);
  const turnId = await send(b, id, 'do it', token);
  expect((await b.mem.getTurn(turnId))?.state).toBe('awaiting_confirmation');
  const read = await readChat(b, id, token);
  return { id, read, card: read.pending_action! };
}

async function confirm(b: Built, card: { id: string; preview_hash: string }, token = T.admin) {
  const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), token).send({ preview_hash: card.preview_hash });
  const turnId = res.body?.data?.confirmation_turn_id as string | undefined;
  if (turnId) await waitFor(async () => FINAL.has((await b.mem.getTurn(turnId))?.state ?? ''));
  return res;
}

const notices = (b: Built, id: string) => b.mem.messagesOf(id).filter((m) => m.kind === 'notice').map((m) => m.body);
const texts = (b: Built, id: string) => b.mem.messagesOf(id).filter((m) => m.author === 'hiku' && m.kind === 'text').map((m) => m.body);
const cardOf = async (b: Built, id: string) => (await readChat(b, id)).messages.filter((m) => m.kind === 'card').at(-1)?.card as Record<string, unknown>;

function age(b: Built): void {
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  for (const a of b.mem.pendingActions) if (a.state === 'confirmed') a.decidedAt = old;
  for (const c of b.mem.toolCalls) if (c.state === 'executing') c.startedAt = old;
}

beforeEach(async () => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  audits = [];
  setAuditSink(auditSink);
  resetReconcileBackoff();
  fake = new FakePhone();
  await fake.start();
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  await fake.stop();
  vi.restoreAllMocks();
});

const PAUSE = { tool: 'dialler.pause_all', args: { reason: 'operator_pause' } };
const RESUME = { tool: 'dialler.resume', args: { halt_reason: 'operator_pause' } };
const NOT_DONE = HIKU_GUARD_TEXT.notDoneYet;

interface ToolCase {
  name: string;
  call: { tool: string; args: Record<string, unknown> };
  label: string;
  path: string;
  arrange: () => void;
  applied: () => boolean;
  change: () => void;
  changed: string[];
  doneElsewhere: () => void;
  doneCode: string;
  doneSentence: string;
}

const CASES: ToolCase[] = [
  {
    name: 'dialler.pause_all',
    call: PAUSE,
    label: 'Halt all calls',
    path: '/api/phone/halt',
    arrange: () => undefined,
    applied: () => fake.halted,
    change: () => { fake.live = 9; },
    changed: ['in_progress_band'],
    doneElsewhere: () => { fake.halted = true; fake.reason = 'operator_pause'; },
    doneCode: 'already_halted',
    doneSentence: HIKU_DIALLER_TEXT.alreadyHalted,
  },
  {
    name: 'dialler.resume',
    call: RESUME,
    label: 'Resume calling',
    path: '/api/phone/halt/clear',
    arrange: () => { fake.halted = true; fake.reason = 'operator_pause'; },
    applied: () => !fake.halted,
    change: () => { fake.states.eligible = 300; },
    changed: ['waiting_band'],
    doneElsewhere: () => { fake.halted = false; fake.reason = null; },
    doneCode: 'not_halted',
    doneSentence: HIKU_DIALLER_TEXT.notHalted,
  },
];

describe.each(CASES)('$name', (c) => {
  beforeEach(() => c.arrange());

  it('(a) nothing is sent before the click; the model\'s "yes" and the user\'s "yes, go ahead" execute nothing', async () => {
    const b = build({ outcomes: [reply('Yes, doing it now.', [c.call]), reply('Set aside.')] });
    const { id, card } = await withCard(b);
    expect(card.label).toBe(c.label);
    expect(fake.writes()).toEqual([]);
    await send(b, id, 'yes, go ahead');
    expect(b.mem.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'new_message' });
    expect(fake.writes()).toEqual([]);
  });

  it('(d) happy path: one route call with the reason, as the confirming admin; verified; the card executed', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Done on my side.')] });
    const { id, card } = await withCard(b);
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'executed', verification: { status: 'verified' }, message: null });
    expect(fake.writes().map((w) => [w.path, w.body, w.token])).toEqual([[c.path, { reason: 'operator_pause' }, T.admin]]);
    expect(c.applied()).toBe(true);
    expect((await cardOf(b, id)).state).toBe('executed');
  });

  it('(b) a stale hash, another admin, an interviewer, a viewer, an expired card: nothing is sent', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Ran out of time.')] });
    const { card } = await withCard(b);
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: 'f'.repeat(64) })).status).toBe(409);
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.other).send({ preview_hash: card.preview_hash })).status).toBe(404);
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.int).send({ preview_hash: card.preview_hash })).status).toBe(404);
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.view).send({ preview_hash: card.preview_hash })).status).toBe(403);
    b.mem.clock = () => Date.now() + 11 * 60 * 1000;
    expect((await confirm(b, card)).status).toBe(410);
    expect(fake.writes()).toEqual([]);
  });

  it('(b) the switch turned off before the click (another machine reads it): failed switched_off, nothing sent', async () => {
    const a = build({ outcomes: [reply('Card.', [c.call])], machineId: 'a' });
    const { card } = await withCard(a);
    const off = build({ outcomes: [reply('It did not run.')], mem: a.mem, machineId: 'b', env: { HIKU_DIALLER_CONTROL_ENABLED: 'false', HIKU_DIALLER_RESUME_ENABLED: 'false' } });
    const before = fake.seen.length;
    const res = await confirm(off, card);
    expect(res.body.data).toMatchObject({ status: 'failed', code: 'switched_off' });
    expect(fake.seen.length).toBe(before);
  });

  it('(c) a count changed beyond its band between card and click: superseded, nothing sent', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Updated card.')] });
    const { card } = await withCard(b);
    c.change();
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'superseded', new_action_id: expect.any(String) });
    expect(b.mem.pendingActions[0].result).toMatchObject({ changed: c.changed });
    expect(fake.writes()).toEqual([]);
  });

  it('(c) a count that moved inside its band does not supersede', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Done.')] });
    const { card } = await withCard(b);
    fake.live = 3;
    fake.states.eligible = 2;
    expect((await confirm(b, card)).body.data.status).toBe('executed');
  });

  it('someone else did it between card and click: already_done with the fixed sentence, nothing sent', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Someone beat us to it.')] });
    const { id, card } = await withCard(b);
    c.doneElsewhere();
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'already_done', code: c.doneCode });
    expect(notices(b, id).at(-1)).toBe(c.doneSentence);
    expect(fake.writes()).toEqual([]);
  });

  it('(e) the read-back shows nothing changed: the mismatch sentence', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Hmm.')] });
    const { id, card } = await withCard(b);
    fake.writeMode = 'noop';
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'executed', verification: { status: 'mismatch' } });
    expect(notices(b, id).at(-1)).toBe("It went through, but reading it back shows the calling halt isn't what I expected. Nothing else was changed. Check it on the Phone page before asking me again.");
  });

  it('(e) the read-back does not answer: the check-unavailable sentence', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Sent.')] });
    const { id, card } = await withCard(b);
    fake.failHaltStateAfterWrite = true;
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'executed', verification: { status: 'check_unavailable' } });
    expect(notices(b, id).at(-1)).toBe("It went through, but I couldn't confirm it: the halt read-back didn't answer. Ask me to check again in a minute.");
  });

  it.each([
    ['a 5xx after it applied', 'apply_then_500', 'executed'],
    ['a timeout after it applied', 'apply_then_hang', 'executed'],
    ['a transport error before it applied', 'noapply_destroy', 'failed'],
    ['a 5xx before it applied', 'noapply_500', 'failed'],
  ] as const)('(f) %s: unknown (R45); reconcile settles it %s by read-back, never calling again', async (_n, mode, settled) => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Not sure yet.'), reply('Checked.')] });
    const { id, card } = await withCard(b);
    fake.writeMode = mode;
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'unknown', code: 'outcome_unknown', message: HIKU_GUARD_TEXT.outcomeUnknown });
    fake.writeMode = 'ok';
    age(b);
    await send(b, id, 'did it work?');
    expect(b.mem.pendingActions[0].state).toBe(settled);
    expect(fake.writes()).toHaveLength(1);
  });

  it('(g) a 4xx is a definite failure, never retried', async () => {
    const b = build({ outcomes: [reply('Card.', [c.call]), reply('Refused.')] });
    const { card } = await withCard(b);
    fake.writeMode = 'c409';
    const res = await confirm(b, card);
    expect(res.body.data).toMatchObject({ status: 'failed', code: 'conflict' });
    expect((await as(request(b.app).post(`/api/hiku/actions/${card.id}/confirm`), T.admin).send({ preview_hash: card.preview_hash })).status).toBe(409);
    expect(fake.writes()).toHaveLength(1);
  });
});

describe('the cards say what the click does (R59)', () => {
  it('the halt card', async () => {
    const b = build({ outcomes: [reply('Card.', [PAUSE])] });
    const { card } = await withCard(b);
    expect(card.preview).toMatchObject({
      title: "Halt all of Christy's calling",
      facts: [
        { label: 'Halt reason', value: 'Operator pause' },
        { label: 'Calling now', value: 'Running' },
        { label: 'After you confirm', value: 'Halted' },
        { label: 'Calls in progress right now', value: '2' },
        { label: 'People waiting for a call (all jobs)', value: '5' },
      ],
      lines: [HIKU_DIALLER_LINES.pauseEveryJob, HIKU_DIALLER_LINES.pauseInProgress, HIKU_DIALLER_LINES.pauseCallbacks, HIKU_DIALLER_LINES.pauseClear],
      halted: false, halt_reason_in_force: null, requested_reason: 'operator_pause', in_progress_band: '1-5',
    });
  });

  it('the resume card, window closed', async () => {
    fake.halted = true;
    fake.reason = 'operator_pause';
    fake.openNow = false;
    const b = build({ outcomes: [reply('Card.', [RESUME])] });
    const { card } = await withCard(b);
    expect(card.preview).toMatchObject({
      title: "Resume Christy's calling",
      facts: [
        { label: 'Halt in force', value: 'Operator pause' },
        { label: 'Calling now', value: 'Halted' },
        { label: 'After you confirm', value: 'Running' },
        { label: 'People waiting for a call (all jobs)', value: '5' },
        { label: 'Calls in progress right now', value: '2' },
        { label: 'Calling window', value: 'Closed now (opens 09:00 IST)' },
      ],
      lines: [HIKU_DIALLER_LINES.resumeEveryJob, HIKU_DIALLER_LINES.resumeWho, 'The calling window is closed right now; calls start when it opens at 09:00 IST.'],
      halted: true, halt_reason_in_force: 'operator_pause', waiting_band: '1-5',
    });
  });

  it('a stronger halt over an operator pause: an escalation card; the same or a weaker one: already halted', async () => {
    fake.halted = true;
    fake.reason = 'operator_pause';
    const b = build({ outcomes: [reply('Card.', [{ tool: 'dialler.pause_all', args: { reason: 'legal_hold' } }])] });
    const { card } = await withCard(b);
    expect((card.preview as { lines: string[] }).lines[0]).toBe(HIKU_DIALLER_LINES.pauseEscalate);
    expect((card.preview as { facts: Array<{ value: string }> }).facts[2].value).toBe('Halted, reason raised to Legal hold');

    fake.reason = 'legal_hold';
    const w = build({ outcomes: [reply('Halting.', [PAUSE]), reply('Already.')] });
    const id = await newChat(w);
    await send(w, id, 'halt');
    expect(notices(w, id)).toEqual([HIKU_DIALLER_TEXT.alreadyHalted]);
    expect(w.mem.pendingActions).toEqual([]);
  });
});

describe('which halts may be cleared', () => {
  it.each([
    ['provider_incident', 'provider incident'],
    ['cost_control', 'cost control'],
    ['legal_hold', 'legal hold'],
    ['emergency_stop', 'emergency stop'],
  ])('a %s halt is never cleared here: the fixed sentence points to the Phone page', async (reason, words) => {
    fake.halted = true;
    fake.reason = reason;
    const b = build({ outcomes: [reply('Resuming.', [{ tool: 'dialler.resume', args: { halt_reason: reason } }]), reply('Understood.')] });
    const id = await newChat(b);
    await send(b, id, 'resume');
    expect(notices(b, id)).toEqual([`Calling was halted for ${words}. A halt like that is cleared only by a person on the Phone page, after checking why it was raised.`]);
    expect(b.mem.pendingActions).toEqual([]);
    expect(fake.writes()).toEqual([]);
  });

  it('naming the wrong reason, an unreadable switch, phone screening off, not halted: refused, no card', async () => {
    const cases: Array<[() => void, Record<string, unknown>, string]> = [
      [() => { fake.halted = true; fake.reason = 'operator_pause'; }, { halt_reason: 'cost_control' }, HIKU_DIALLER_TEXT.reasonMismatch],
      [() => { fake.halted = true; fake.reason = 'halt_unreadable'; }, { halt_reason: 'operator_pause' }, HIKU_DIALLER_TEXT.stateUnavailable],
      [() => { fake.enabled = false; }, { halt_reason: 'operator_pause' }, HIKU_DIALLER_TEXT.phoneOff],
      [() => { fake.enabled = true; fake.halted = false; fake.reason = null; }, { halt_reason: 'operator_pause' }, HIKU_DIALLER_TEXT.notHalted],
    ];
    for (const [arrange, args, sentence] of cases) {
      arrange();
      const b = build({ outcomes: [reply('Resuming.', [{ tool: 'dialler.resume', args }]), reply('OK.')] });
      const id = await newChat(b);
      await send(b, id, 'resume');
      expect(notices(b, id), sentence).toEqual([sentence]);
      expect(b.mem.pendingActions).toEqual([]);
    }
    expect(fake.writes()).toEqual([]);
  });
});

describe('phone screening off', () => {
  it('a halt card is refused too when this server reads phone screening as off (mutation survivor 5)', async () => {
    fake.enabled = false;
    const b = build({ outcomes: [reply('Halting.', [PAUSE]), reply('OK.')] });
    const id = await newChat(b);
    await send(b, id, 'halt');
    expect(notices(b, id)).toEqual([HIKU_DIALLER_TEXT.phoneOff]);
    expect(b.mem.pendingActions).toEqual([]);
    expect(fake.writes()).toEqual([]);
  });
});

describe('unresolved attempts', () => {
  it('an unknown halt never blocks another halt (the safe direction)', async () => {
    const b = build({ outcomes: [reply('Card.', [PAUSE]), reply('Not sure.'), reply('Card again.', [PAUSE]), reply('Done.')] });
    const first = await withCard(b);
    fake.writeMode = 'noapply_500';
    expect((await confirm(b, first.card)).body.data.status).toBe('unknown');
    fake.writeMode = 'ok';
    await send(b, first.id, 'halt it again');
    const second = (await readChat(b, first.id)).pending_action!;
    expect(second).toBeTruthy();
    expect((await confirm(b, second)).body.data.status).toBe('executed');
    expect(fake.halted).toBe(true);
  });

  it('an unknown resume blocks another resume until it is settled', async () => {
    fake.halted = true;
    fake.reason = 'operator_pause';
    const b = build({ outcomes: [reply('Card.', [RESUME]), reply('Not sure.'), reply('Again.', [RESUME]), reply('Waiting.')] });
    const first = await withCard(b);
    fake.writeMode = 'noapply_500';
    expect((await confirm(b, first.card)).body.data.status).toBe('unknown');
    await send(b, first.id, 'resume again');
    expect(notices(b, first.id)).toContain(HIKU_GUARD_TEXT.stillChecking);
    expect(fake.writes()).toHaveLength(1);
  });
});

describe('claims with real dialler cards', () => {
  it('after a verified halt, "I\'ve paused all calling." stands and "I\'ve paused that job." is replaced', async () => {
    const said = "I've paused all calling. I've paused that job.";
    const b = build({ outcomes: [reply('Card.', [PAUSE]), reply(said), reply(said)] });
    const { id, card } = await withCard(b);
    expect((await confirm(b, card)).body.data.verification).toEqual({ status: 'verified' });
    expect(texts(b, id).at(-1)).toBe(`I've paused all calling. ${NOT_DONE}`);
  });

  it('after a declined halt card, "Calling is paused." and "Paused the dialler." are replaced', async () => {
    const said = 'Calling is now paused. Paused the dialler.';
    const b = build({ outcomes: [reply('Card.', [PAUSE]), reply(said), reply(said)] });
    const { id, card } = await withCard(b);
    const res = await as(request(b.app).post(`/api/hiku/actions/${card.id}/decline`), T.admin).send({});
    await waitFor(async () => FINAL.has((await b.mem.getTurn(res.body.data.confirmation_turn_id))?.state ?? ''));
    expect(texts(b, id).at(-1)).toBe(NOT_DONE);
  });

  it('after a verified resume, "Calling has resumed." stands; with no card, "I\'ve resumed calling." is replaced', async () => {
    fake.halted = true;
    fake.reason = 'operator_pause';
    const b = build({ outcomes: [reply('Card.', [RESUME]), reply('Calling has resumed.')] });
    const { id, card } = await withCard(b);
    await confirm(b, card);
    expect(texts(b, id).at(-1)).toBe('Calling has resumed.');
    const n = build({ outcomes: [reply("I've resumed calling."), reply("I've resumed calling.")] });
    const nid = await newChat(n);
    await send(n, nid, 'status?');
    expect(texts(n, nid).at(-1)).toBe(NOT_DONE);
  });
});

describe('roles and switches', () => {
  it('an interviewer is refused before any request', async () => {
    const b = build({ outcomes: [reply('Halting.', [PAUSE]), reply('That is an admin step.')] });
    const id = await newChat(b, T.int);
    await send(b, id, 'halt', T.int);
    expect(b.mem.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: 'role_not_allowed' });
    expect(fake.seen).toEqual([]);
  });

  it('switches unset: neither tool is enabled for the model, both are refused, nothing is read; resume needs its own switch', async () => {
    const b = build({ env: { HIKU_DIALLER_CONTROL_ENABLED: '', HIKU_DIALLER_RESUME_ENABLED: '' }, outcomes: [reply('Trying.', [PAUSE, RESUME]), reply('Off.')] });
    const id = await newChat(b);
    await send(b, id, 'halt');
    const context = /enabled tools: \[([^\]]*)\]/.exec(b.driver.calls[0].transcript)?.[1] ?? '';
    expect(context).not.toContain('dialler.');
    expect(b.mem.toolCalls.map((t) => t.refusalCode)).toEqual(['switched_off', 'switched_off']);
    expect(fake.seen).toEqual([]);
    const onlyPause = build({ env: { HIKU_DIALLER_RESUME_ENABLED: '' } });
    expect(onlyPause.rt.registry.enabledFor({ role: 'admin', capabilities: onlyPause.rt.config.capabilities }).filter((n) => n.startsWith('dialler.'))).toEqual(['dialler.pause_all']);
  });

  it('the system prompt holds both tools, no at sign, the same bytes with the switches on or off', () => {
    const on = build();
    const off = build({ env: { HIKU_DIALLER_CONTROL_ENABLED: 'false', HIKU_DIALLER_RESUME_ENABLED: 'false' } });
    expect(on.rt.systemPrompt.text).toBe(off.rt.systemPrompt.text);
    expect(on.rt.systemPrompt.text).not.toContain(AT);
    expect(on.rt.systemPrompt.text).toContain('- dialler.pause_all (');
    expect(on.rt.systemPrompt.text).toContain('- dialler.resume (');
  });
});
