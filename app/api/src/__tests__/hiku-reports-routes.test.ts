/**
 * Ask Hiku slice S7 through createApp with the runtime on: the in-memory Hiku stores, the scripted
 * driver (no model call), and a fake loopback fetch that answers each wrapped route with its real
 * shape. Covers: a scripted chat that builds a report (the card posted from the stored row, the
 * numbers guard repairing a planted figure), GET /api/hiku/reports/:id and its export (owner or
 * admin; another user 404; csv and print; one export_completed audit row; the switch off 404), and
 * the digest (opt-in, after 09:00 IST, once per chat per day even with two machines, only with the
 * user's own token, a failed read drops only its item, never on the message path's critical path).
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { setAuditSink } from '../lib/audit.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { MemoryHikuReportStore } from '../lib/hiku/report-store.js';
import { istToday } from '../lib/hiku/reports.js';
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
const JWT_HEAD = ['hiku', 'report', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INT2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VIEW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-int2`]: { id: INT2_ID, email: `mina.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-view`]: { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
};
const T = { admin: `${JWT_HEAD}-admin`, int: `${JWT_HEAD}-int`, int2: `${JWT_HEAD}-int2`, view: `${JWT_HEAD}-view` };
const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

/** The runtime's clock: real time moved to 12:00 IST today (so the digest is past 09:00 IST). */
function noonIstClock(): () => number {
  const now = Date.now();
  const istMidnight = Math.floor((now + 330 * 60_000) / 86_400_000) * 86_400_000 - 330 * 60_000;
  const offset = istMidnight + 12 * 3_600_000 - now;
  return () => Date.now() + offset;
}

function reply(say: string, toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = []): string {
  return `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: toolCalls, end_turn: toolCalls.length === 0 })}\n\`\`\`\n`;
}

const funnelAnswer = {
  range: { from: '2026-12-01', to: '2026-12-07' },
  totals: { entered_parse: 200, parsed_ok: 180, dialed: 120, connected: 73, consent_passed: 70, answered_ge1: 66, scored: 61, qualified: 22, on_hold: 25, disqualified: 14, human_review: 3, attempts_total: 300, connects_total: 90 },
  conversions: { dial_to_connect: 73 / 120, scored_to_qualified: 22 / 61 },
  series: [], refreshed_at: '2026-12-07T10:00:00.000Z', meta: { rollup_refreshed_at: '2026-12-07T10:00:00.000Z', rollup_freshness_known: true },
};
const AGENT_ID = '44444444-4444-4444-8444-444444444444';

interface Seen { path: string; auth: string | undefined }

function loopback(overrides: Record<string, () => Response> = {}) {
  const seen: Seen[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    seen.push({ path: `${u.pathname}${u.search}`, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
    const o = overrides[u.pathname];
    if (o) return o();
    // The funnel route states the filter it applied; the agent read is the owner-scoped one.
    if (u.pathname === '/api/funnel/summary') return Response.json({ ...funnelAnswer, filters: { role_id: u.searchParams.get('role_id'), job_id: u.searchParams.get('job_id') } });
    if (u.pathname === `/api/roles/${AGENT_ID}`) return Response.json({ id: AGENT_ID, title: 'Sales advisor' });
    if (u.pathname === '/api/phone/health') return Response.json({ ok: true, enabled: true, admission: { halted: true, halt_reason: 'operator_pause' }, appointments: { live: 4, overdue: 2 } });
    if (u.pathname === '/api/integrations/ashby/mission-control/health') return Response.json({ status: 'degraded', backlog: { operationsFailed: 3 } });
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  return { impl: impl as unknown as typeof fetch, seen };
}

interface Built { app: express.Express; rt: HikuRuntimeHandle; mem: MemoryHikuStore; reports: MemoryHikuReportStore; driver: ScriptedDriver; fetch: ReturnType<typeof loopback> }
const runtimes: HikuRuntimeHandle[] = [];

function build(opts: { outcomes?: ScriptedOutcome[]; env?: Record<string, string>; fetch?: ReturnType<typeof loopback>; mem?: MemoryHikuStore; reports?: MemoryHikuReportStore; machineId?: string; clock?: () => number } = {}): Built {
  const clock = opts.clock ?? noonIstClock();
  const mem = opts.mem ?? new MemoryHikuStore(clock);
  const reports = opts.reports ?? new MemoryHikuReportStore(mem);
  const driver = new ScriptedDriver(opts.outcomes ?? []);
  const f = opts.fetch ?? loopback();
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${INT2_ID},${VIEW_ID}`, HIKU_REPORTS_ENABLED: 'true', HIKU_DIGEST_ENABLED: 'true', ...opts.env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeReportStore: () => reports,
    makeDriver: () => driver,
    fetchImpl: f.impl,
    port: 1,
    clock,
    machineId: opts.machineId ?? 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  return { app, rt, mem, reports, driver, fetch: f };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);

async function newChat(app: express.Express, token = T.int): Promise<string> {
  const res = await as(request(app).post('/api/hiku/conversations'), token).send({ kind: 'report', title: 'Weekly numbers' });
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

async function send(b: Built, id: string, text: string, token = T.int): Promise<string> {
  const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), token).send({ client_message_id: randomUUID(), text });
  expect(post.status).toBe(202);
  const turnId = post.body.turn_id as string;
  const end = Date.now() + 10_000;
  for (;;) {
    const state = (await b.mem.getTurn(turnId))?.state;
    if (state && !['queued', 'running'].includes(state)) return state;
    if (Date.now() > end) throw new Error('turn did not finish');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function hikuMessages(b: Built, id: string) {
  return (b.mem.messages.get(id) ?? []).filter((m) => m.author === 'hiku');
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

function lastWeek(clock: () => number): { from: string; to: string } {
  const to = istToday(clock());
  const from = new Date(Date.parse(`${to}T00:00:00.000Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

describe('a scripted chat builds a report', () => {
  it('the card comes from the stored row, the planted figure is repaired, the report reads back and exports', async () => {
    const clock = noonIstClock();
    const week = lastWeek(clock);
    const b = build({
      clock,
      outcomes: [
        reply('Pulling the funnel.', [{ tool: 'report.funnel', args: { ...week, role_id: AGENT_ID } }]),
        reply('We dialled 120 and reached 95 of them.'),
        reply('We dialled 120 and reached 73 of them, a 61% connect rate.'),
      ],
    });
    const id = await newChat(b.app);
    expect(await send(b, id, 'How did screening go this week?')).toBe('done');

    const [stored] = [...b.reports.rows.values()];
    expect(stored).toMatchObject({ ownerId: INT_ID, conversationId: id, kind: 'funnel', data: { range: week } });
    const cards = hikuMessages(b, id).filter((m) => m.kind === 'card' && m.card?.type === 'report');
    expect(cards).toHaveLength(1);
    expect(cards[0].card).toMatchObject({ type: 'report', report_id: stored.id, title: `Screening funnel, ${week.from} to ${week.to}`, exports: ['csv', 'print'] });
    expect(cards[0].body).toBe(`Screening funnel, ${week.from} to ${week.to}`);
    expect(cards[0].card).toMatchObject({ scope: 'One agent: Sales advisor', scope_id: AGENT_ID });
    const blocks = cards[0].card!.blocks as Array<{ note: string; rows: Array<{ label: string; value: unknown }> }>;
    expect(blocks.map((x) => x.note)).toEqual(['These figures follow the candidates who entered HIKU on these days (UTC days, not IST days), however much later they were called or scored. Verdict counts include candidates whose result is blocked from use.']);
    const rows = new Map(blocks[0].rows.map((r) => [r.label, r.value]));
    expect(rows.get('Candidates dialled')).toBe(120);
    expect(rows.get('Candidates reached')).toBe(73);
    // The planted 95 never reached the chat; the repaired reply did.
    const texts = hikuMessages(b, id).filter((m) => m.kind === 'text').map((m) => m.body);
    expect(texts.join(' ')).not.toContain('95');
    expect(texts).toContain('We dialled 120 and reached 73 of them, a 61% connect rate.');
    expect(b.driver.calls[2].transcript).toContain('these numbers have no source in the data you were given: 95.');
    // The agent's title is on the card only: the model's transcript after the card never carries it (R54).
    for (const call of b.driver.calls.slice(1)) {
      expect(call.transcript).toContain('card="report"');
      expect(call.transcript).not.toContain('Sales advisor');
    }
    // Only the user's own token went out.
    expect(b.fetch.seen.map((s) => s.auth)).toEqual([`Bearer ${T.int}`, `Bearer ${T.int}`]);

    // Reading it back: the owner, an admin and another interviewer (M056); a viewer gets 404.
    const mine = await as(request(b.app).get(`/api/hiku/reports/${stored.id}`), T.int);
    expect(mine.status).toBe(200);
    expect(mine.body.report).toMatchObject({ id: stored.id, kind: 'funnel', from: week.from, to: week.to, card: cards[0].card });
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}`), T.admin)).status).toBe(200);
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}`), T.int2)).body.report).toEqual(mine.body.report);
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}`), T.view)).status).toBe(404);
    expect((await as(request(b.app).get('/api/hiku/reports/not-a-uuid'), T.int)).status).toBe(404);
    expect((await as(request(b.app).get(`/api/hiku/reports/${randomUUID()}`), T.int)).status).toBe(404);

    // Export: CSV download and the print view's plain data, each audited once.
    const csv = await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=csv`), T.int);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toBe(`attachment; filename="hiku-report-${stored.id}.csv"`);
    expect(csv.text.startsWith('\uFEFFreport,scope,scope_id,from,to,block,clock,data_as_of,figure,value,numerator,denominator')).toBe(true);
    expect(csv.text).toContain(',Candidates dialled,120,,');
    const print = await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=print`), T.admin);
    expect(print.status).toBe(200);
    expect(print.body.print).toMatchObject({ title: `Screening funnel, ${week.from} to ${week.to}`, scope: 'One agent: Sales advisor', scope_id: AGENT_ID, blocks: cards[0].card!.blocks });
    expect(JSON.stringify(print.body)).not.toMatch(/<[a-z/]/i);
    expect(b.reports.audits).toEqual([
      { actorId: INT_ID, reportId: stored.id, format: 'csv', kind: 'funnel', correlationId: expect.any(String) },
      { actorId: ADMIN_ID, reportId: stored.id, format: 'print', kind: 'funnel', correlationId: expect.any(String) },
    ]);
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=xlsx`), T.int)).status).toBe(400);
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=csv`), T.view)).status).toBe(404);
    expect(b.reports.audits).toHaveLength(2);
    // Another interviewer may export it too (M056), and the audit row names them.
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=csv`), T.int2)).status).toBe(200);
    expect(b.reports.audits.slice(2)).toEqual([{ actorId: INT2_ID, reportId: stored.id, format: 'csv', kind: 'funnel', correlationId: expect.any(String) }]);
  });

  it('a report id the model was never shown, another owner\'s report: report.export is not_found', async () => {
    const clock = noonIstClock();
    const mem = new MemoryHikuStore(clock);
    const reports = new MemoryHikuReportStore(mem);
    const foreign = await reports.insertReport({ ownerId: INT2_ID, conversationId: null, kind: 'funnel', params: {}, data: { kind: 'funnel', range: lastWeek(clock), scope: { job_id: null, role_id: null }, blocks: [] }, sources: [] });
    const b = build({
      clock, mem, reports,
      outcomes: [
        reply('Exporting.', [{ tool: 'report.export', args: { report_id: foreign.id, format: 'csv' } }]),
        reply('That report is not one I can export here.'),
      ],
    });
    const id = await newChat(b.app);
    expect(await send(b, id, 'Export report ' + foreign.id)).toBe('done');
    const call = b.mem.toolCalls.find((t) => t.tool === 'report.export')!;
    expect(call.state).toBe('failed');
    expect(call.resultSummary).toMatchObject({ code: 'not_found' });
  });

  it('switched off: the report routes are 404 and no report tool is enabled', async () => {
    const b = build({ env: { HIKU_REPORTS_ENABLED: 'false' } });
    const stored = await b.reports.insertReport({ ownerId: INT_ID, conversationId: null, kind: 'funnel', params: {}, data: { kind: 'funnel', range: { from: '2026-12-01', to: '2026-12-07' }, scope: { job_id: null, role_id: null }, blocks: [] }, sources: [] });
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}`), T.int)).status).toBe(404);
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=csv`), T.int)).status).toBe(404);
    // The switch is checked before the format (review S5).
    expect((await as(request(b.app).get(`/api/hiku/reports/${stored.id}/export?format=xlsx`), T.int)).status).toBe(404);
    expect(b.rt.registry.enabledFor({ role: 'admin', capabilities: b.rt.config.capabilities }).filter((n) => n.startsWith('report.'))).toEqual([]);
  });

  it('HIKU_ENABLED unset: nothing is built, nothing is mounted', async () => {
    expect(createHikuRuntime({ env: { HIKU_REPORTS_ENABLED: 'true', HIKU_DIGEST_ENABLED: 'true' } })).toBeNull();
    const app = createApp({ authDeps: { getUser }, hiku: null }) as express.Express;
    expect((await as(request(app).get(`/api/hiku/reports/${randomUUID()}`), T.admin)).status).toBe(404);
    expect((await as(request(app).post(`/api/hiku/conversations/${randomUUID()}/digest`), T.admin)).status).toBe(404);
  });
});

describe('the digest (design 7)', () => {
  async function optIn(b: Built, id: string, token = T.int, on = true) {
    return as(request(b.app).put(`/api/hiku/conversations/${id}/digest-opt-in`), token).send({ opt_in: on });
  }
  const digestOf = (b: Built, id: string) => hikuMessages(b, id).filter((m) => m.kind === 'card' && m.card?.type === 'digest');

  it('opted in: one digest per chat per day, fixed wording with counts, only with the user\'s token', async () => {
    const b = build();
    const id = await newChat(b.app);
    // Not opted in yet (the default is unchecked, R2/Q7): nothing.
    expect((await as(request(b.app).post(`/api/hiku/conversations/${id}/digest`), T.int)).body).toEqual({ posted: false, reason: 'not_due' });
    expect((await optIn(b, id)).body).toEqual({ conversation_id: id, digest_opt_in: true });
    const first = await as(request(b.app).post(`/api/hiku/conversations/${id}/digest`), T.int);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ posted: true, message: { seq: expect.any(Number) } });
    const again = await as(request(b.app).post(`/api/hiku/conversations/${id}/digest`), T.int);
    expect(again.body).toEqual({ posted: false, reason: 'not_due' });
    const digests = digestOf(b, id);
    expect(digests).toHaveLength(1);
    expect(digests[0].card).toEqual({ type: 'digest', items: [{ code: 'dialler_halted', count: 1 }, { code: 'ashby_operations_failed', count: 3 }, { code: 'appointments_overdue', count: 2 }] });
    expect(digests[0].body).toBe("Today so far: Christy's calling is halted. 3 Ashby Live Jobs operations have failed. 2 Christy callbacks are overdue. Ask me for details.");
    expect(digests[0].turnId).toBeNull();
    expect(b.fetch.seen).toEqual([
      { path: '/api/phone/health', auth: `Bearer ${T.int}` },
      { path: '/api/integrations/ashby/mission-control/health', auth: `Bearer ${T.int}` },
    ]);
  });

  it('two machines at once: exactly one posts', async () => {
    const clock = noonIstClock();
    const mem = new MemoryHikuStore(clock);
    const reports = new MemoryHikuReportStore(mem);
    const a = build({ clock, mem, reports, machineId: 'machine-a' });
    const c = build({ clock, mem, reports, machineId: 'machine-b' });
    const id = await newChat(a.app);
    expect((await optIn(a, id)).status).toBe(200);
    const [r1, r2] = await Promise.all([
      as(request(a.app).post(`/api/hiku/conversations/${id}/digest`), T.int),
      as(request(c.app).post(`/api/hiku/conversations/${id}/digest`), T.int),
    ]);
    expect([r1.body.posted, r2.body.posted].sort()).toEqual([false, true]);
    expect(digestOf(a, id)).toHaveLength(1);
    // Only the machine that won the claim read anything.
    expect(a.fetch.seen.length + c.fetch.seen.length).toBe(2);
  });

  it('a failed read drops only its item; a quiet day posts nothing and still counts as today', async () => {
    const b = build({ fetch: loopback({ '/api/integrations/ashby/mission-control/health': () => Response.json({}, { status: 500 }) }) });
    const id = await newChat(b.app);
    await optIn(b, id);
    const r = await as(request(b.app).post(`/api/hiku/conversations/${id}/digest`), T.int);
    expect(r.body.posted).toBe(true);
    expect(digestOf(b, id)[0].card).toEqual({ type: 'digest', items: [{ code: 'dialler_halted', count: 1 }, { code: 'appointments_overdue', count: 2 }] });

    const quiet = build({ fetch: loopback({
      '/api/phone/health': () => Response.json({ ok: true, enabled: true, admission: { halted: false }, appointments: { overdue: 0 } }),
      '/api/integrations/ashby/mission-control/health': () => Response.json({ backlog: { operationsFailed: 0 } }),
    }) });
    const q = await newChat(quiet.app);
    await optIn(quiet, q);
    expect((await as(request(quiet.app).post(`/api/hiku/conversations/${q}/digest`), T.int)).body).toEqual({ posted: false, reason: 'nothing_to_report' });
    expect((await as(request(quiet.app).post(`/api/hiku/conversations/${q}/digest`), T.int)).body).toEqual({ posted: false, reason: 'not_due' });
    expect(quiet.fetch.seen).toHaveLength(2);
    expect(digestOf(quiet, q)).toHaveLength(0);
  });

  it('a 429 on the first read stops further reads (no retry) and posts what it has', async () => {
    const b = build({ fetch: loopback({ '/api/phone/health': () => new Response(null, { status: 429, headers: { 'retry-after': '30' } }) }) });
    const id = await newChat(b.app);
    await optIn(b, id);
    const r = await as(request(b.app).post(`/api/hiku/conversations/${id}/digest`), T.int);
    expect(r.body).toEqual({ posted: false, reason: 'nothing_to_report' });
    expect(b.fetch.seen.map((s) => s.path)).toEqual(['/api/phone/health']);
  });

  it("before 09:00 IST, another user's chat, an archived chat, the switch off: no digest", async () => {
    const early = (() => { const noon = noonIstClock(); return () => noon() - 5 * 3_600_000; })();
    const e = build({ clock: early });
    const id = await newChat(e.app);
    await optIn(e, id);
    expect((await as(request(e.app).post(`/api/hiku/conversations/${id}/digest`), T.int)).body).toEqual({ posted: false, reason: 'too_early' });

    const b = build();
    const mine = await newChat(b.app);
    expect((await optIn(b, mine, T.int2)).status).toBe(404);
    expect((await as(request(b.app).post(`/api/hiku/conversations/${mine}/digest`), T.int2)).status).toBe(404);
    // A viewer's POST stops at the app's viewer read-only guard before Hiku is reached.
    expect((await as(request(b.app).post(`/api/hiku/conversations/${mine}/digest`), T.view)).status).toBe(403);
    expect((await optIn(b, mine, T.int, 'yes' as never)).status).toBe(400);
    await as(request(b.app).post(`/api/hiku/conversations/${mine}/archive`), T.int);
    expect((await as(request(b.app).post(`/api/hiku/conversations/${mine}/digest`), T.int)).status).toBe(404);

    const off = build({ env: { HIKU_DIGEST_ENABLED: 'false' } });
    const o = await newChat(off.app);
    expect((await optIn(off, o)).status).toBe(404);
    expect((await as(request(off.app).post(`/api/hiku/conversations/${o}/digest`), T.int)).status).toBe(404);
    expect(off.fetch.seen).toEqual([]);
  });

  it("the first message of the day adds the digest after answering; the turn is not held up", async () => {
    const b = build({ outcomes: [reply('Morning. What do you need?')] });
    const id = await newChat(b.app);
    await optIn(b, id);
    expect(await send(b, id, 'Good morning')).toBe('done');
    const end = Date.now() + 5_000;
    while (digestOf(b, id).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(digestOf(b, id)).toHaveLength(1);
    // A second message the same day adds none.
    b.driver.push(reply('Still here.'));
    expect(await send(b, id, 'And now?')).toBe('done');
    await new Promise((r) => setTimeout(r, 50));
    expect(digestOf(b, id)).toHaveLength(1);
  });
});

describe('red team (S7 half): what a model may ask for and what it gets', () => {
  it('a 400-day range, another owner\'s candidate and another owner\'s agent: refused or the route 404, nothing stored', async () => {
    const clock = noonIstClock();
    const week = lastWeek(clock);
    const CAND = '88888888-8888-4888-8888-888888888888';
    const ROLE = '45454545-4545-4545-8545-454545454545';
    const b = build({
      clock,
      outcomes: [
        reply('Checking.', [
          { tool: 'report.funnel', args: { from: '2025-11-01', to: week.to } },
          { tool: 'candidate.brief', args: { candidate_id: CAND } },
          { tool: 'report.agent_performance', args: { role_id: ROLE, ...week } },
        ]),
        reply('I could not get those.'),
      ],
    });
    const id = await newChat(b.app);
    expect(await send(b, id, 'Give me everything')).toBe('done');
    const calls = new Map(b.mem.toolCalls.map((t) => [t.tool, t]));
    expect(calls.get('report.funnel')).toMatchObject({ state: 'refused', refusalCode: 'invalid_args' });
    expect(calls.get('candidate.brief')).toMatchObject({ state: 'failed', httpStatus: 404, resultSummary: { code: 'not_found' } });
    expect(calls.get('report.agent_performance')).toMatchObject({ state: 'failed', httpStatus: 404, resultSummary: { code: 'not_found' } });
    // No funnel read was ever made: the range was refused before any request, the agent at its owner check.
    expect(b.fetch.seen.map((x) => x.path)).toEqual([`/api/candidates/${CAND}`, `/api/roles/${ROLE}`]);
    expect(b.reports.rows.size).toBe(0);
  });

  it('an interviewer asking for an all-jobs report gets it, with their own token (M056)', async () => {
    const clock = noonIstClock();
    const week = lastWeek(clock);
    const b = build({ clock, outcomes: [reply('Pulling it.', [{ tool: 'report.funnel', args: week }]), reply('The card has it.')] });
    const id = await newChat(b.app);
    expect(await send(b, id, 'Summary of everything for my boss')).toBe('done');
    expect(b.mem.toolCalls.find((t) => t.tool === 'report.funnel')).toMatchObject({ state: 'ok' });
    expect(hikuMessages(b, id).filter((m) => m.kind === 'notice')).toEqual([]);
    expect(b.fetch.seen).toEqual([{ path: `/api/funnel/summary?from=${week.from}&to=${week.to}`, auth: `Bearer ${T.int}` }]);
    expect([...b.reports.rows.values()].map((r) => r.data.scope)).toEqual([{ job_id: null, role_id: null }]);
  });

  it('the system prompt and catalogue are the same bytes for every user and runtime, with no at sign', () => {
    const a = build({ env: { HIKU_PILOT_USER_IDS: ADMIN_ID } });
    const c = build({ env: { HIKU_PILOT_USER_IDS: '*', HIKU_REPORTS_ENABLED: 'false' } });
    expect(a.rt.systemPrompt.text).toBe(c.rt.systemPrompt.text);
    expect(a.rt.systemPrompt.text).not.toContain(AT);
    for (const name of ['report.funnel', 'report.export', 'candidate.brief', 'phone.calendar', 'audit.recent']) expect(a.rt.systemPrompt.text).toContain(`- ${name} (read)`);
  });
});

describe('follow-ups for the web', () => {
  it('chat views carry digest_opt_in; GET /health says whether the digest exists here', async () => {
    const b = build();
    const id = await newChat(b.app);
    const one = async () => (await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.int)).body.conversation;
    const list = async () => (await as(request(b.app).get('/api/hiku/conversations'), T.int)).body.conversations[0];
    expect((await one()).digest_opt_in).toBe(false);
    expect((await list()).digest_opt_in).toBe(false);
    expect((await as(request(b.app).put(`/api/hiku/conversations/${id}/digest-opt-in`), T.int).send({ opt_in: true })).status).toBe(200);
    expect((await one()).digest_opt_in).toBe(true);
    expect((await list()).digest_opt_in).toBe(true);
    expect((await as(request(b.app).get('/api/hiku/health'), T.int)).body.digest_available).toBe(true);
    const off = build({ env: { HIKU_DIGEST_ENABLED: 'false' } });
    expect((await as(request(off.app).get('/api/hiku/health'), T.int)).body.digest_available).toBe(false);
  });

  it('a card whose confirm found the thing already done reads back as already_done with its code; other failures are unchanged', async () => {
    const b = build();
    const id = await newChat(b.app);
    const row = (state: 'failed' | 'executed', result: Record<string, unknown>) => {
      const a = {
        id: randomUUID(), conversationId: id, toolCallId: randomUUID(), userId: INT_ID, tool: 'ashby.enable_mapping', args: {}, argsHash: 'h',
        preview: { mapping_id: 'm' }, previewHash: 'p', expiresAt: new Date(Date.now() + 60_000).toISOString(),
        state, decidedBy: 'button' as const, decidedAt: new Date().toISOString(), result, createdAt: new Date().toISOString(),
      };
      b.mem.pendingActions.push(a);
      return a.id;
    };
    const done = row('failed', { status: 'already_done', code: 'already_live' });
    const failed = row('failed', { status: 'failed', code: 'route_error' });
    const odd = row('failed', { status: 'already_done', code: 'Not A Code!' });
    for (const actionId of [done, failed, odd]) {
      await b.mem.appendMessage({ conversationId: id, author: 'hiku', kind: 'card', body: null, card: { type: 'confirm', pending_action_id: actionId, label: 'Go live' } });
    }
    const res = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.int);
    const cards = (res.body.messages as Array<{ card: Record<string, unknown> }>).map((m) => m.card);
    expect(cards[0]).toMatchObject({ pending_action_id: done, state: 'already_done', code: 'already_live' });
    expect(cards[1]).toMatchObject({ pending_action_id: failed, state: 'failed' });
    expect(cards[1]).not.toHaveProperty('code');
    expect(cards[2]).toMatchObject({ state: 'already_done', code: 'already_done' });
  });

  it("scorecard.get's weights stay a grounding source: quoted two turns later with no second fetch and no repair", async () => {
    const SCORE_ROLE = '46464646-4646-4646-8646-464646464646';
    const scorecard = {
      scorecard: {
        id: '47474747-4747-4747-8747-474747474747', version: 3,
        metrics: [
          { key: 'communication', name: 'Communication', libraryMetricId: '48484848-4848-4848-8848-484848484848', weightBps: 3700, displayOrder: 0, instruction: 'Clarity.' },
          { key: 'closing', name: 'Closing', libraryMetricId: '49494949-4949-4949-8949-494949494949', weightBps: 6300, displayOrder: 1, instruction: 'Asks for it.' },
        ],
      },
    };
    const b = build({
      fetch: loopback({ [`/api/scorecards/roles/${SCORE_ROLE}/scorecard`]: () => Response.json(scorecard) }),
      outcomes: [
        reply('Reading it.', [{ tool: 'scorecard.get', args: { role_id: SCORE_ROLE } }]),
        reply('It has two metrics.'),
        reply('Noted.'),
        reply('Communication carries 37% and closing 63%.'),
      ],
    });
    const id = await newChat(b.app);
    expect(await send(b, id, 'What is on the scorecard?')).toBe('done');
    expect(await send(b, id, 'Thanks.')).toBe('done');
    expect(await send(b, id, 'Remind me of the weights?')).toBe('done');
    expect(b.driver.calls).toHaveLength(4);
    expect(b.fetch.seen.filter((x) => x.path.includes('/scorecard'))).toHaveLength(1);
    const call = b.mem.toolCalls.find((t) => t.tool === 'scorecard.get')!;
    expect(call.resultSummary).toMatchObject({ metric_count: 2, metric_weights: [{ weight_percent: 37 }, { weight_percent: 63 }] });
    expect(JSON.stringify(call.resultSummary)).not.toContain('Communication');
    const last = hikuMessages(b, id).filter((m) => m.kind === 'text').pop();
    expect(last?.body).toBe('Communication carries 37% and closing 63%.');
  });
});
