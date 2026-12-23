/**
 * hiku-ticket.test.ts: the one-use ticket that lets Ask Hiku use an admin-only route for an interviewer (M056).
 *
 * Every request here goes through the real app: its sign-in, the ticket step, the role gates and the route's own
 * handler, over the same made-up records as access-matrix.test.ts. Nothing leaves the process.
 *
 *  1. The list of routes is exactly the admin-only routes Ask Hiku's tools call, worked out by calling them.
 *  2. A good ticket gives an interviewer the admin's own answer on each of them, and is marked in the audit row.
 *  3. A ticket that is forged, used, late, or for another person, method, path or query does nothing.
 *  4. A viewer, the shared viewer and a switched-off interviewer get nothing from one.
 *  5. Ask Hiku's tools: an interviewer has the admin's list and gets the admin's results.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express, Request } from 'express';
import { createApp } from '../app.js';
import type { AccessResolution, AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import {
  cameThroughHiku, hikuTicketGate, HIKU_TICKET_HEADER, HIKU_TICKET_MAX_LIVE, HIKU_TICKET_ROUTES, HIKU_TICKET_TTL_MS, issueHikuTicket,
} from '../lib/hiku-ticket.js';
import { HIKU_LOOPBACK_TIMEOUT_MS } from '../lib/hiku/route-client.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';
import { ScriptedTurnDriver } from '../lib/hiku/scripted-turn-driver.js';
import { HIKU_ALL_TOOL_ROUTES } from '../lib/hiku/tools/tool-set.js';
import type { HikuToolContext } from '../lib/hiku/tools/registry.js';
import { resetCandidateListReadiness } from '../lib/candidate-list-read.js';
import { supabase } from '../lib/supabase.js';
import { matrixDb } from './support/access-matrix-db.js';
import { describeBody, describeCalls } from './support/access-matrix-record.js';
import { DEFAULTS, FILES, NAMES, NOW, RPC, USERS, buildTables, idOf, type Id, type Kind, type Owner } from './support/access-matrix-world.js';
import { CASES, ownersOf, paramKind } from './support/access-matrix-routes.js';

vi.mock('../lib/supabase.js', async () => {
  const { matrixDb: db } = await import('./support/access-matrix-db.js');
  return { supabase: db.client, RESUME_BUCKET: 'resumes_v2' };
});
vi.mock('dotenv/config', () => ({}));

vi.hoisted(() => {
  // The switches of every feature a listed route or a tool below needs. All of it is made up.
  const made = 'made-up-'.repeat(5);
  Object.assign(process.env, {
    RATE_LIMIT_DEFAULT: '100000', RATE_LIMIT_IP: '100000', RATE_LIMIT_STRICT: '100000', RATE_LIMIT_ROLE_DRAFT: '100000',
    WEB_ORIGIN: 'https://app.test', WORKER_CONTEXT_SECRET: made, AUTH_CACHE_TTL_MS: '0', CANDIDATE_LIST_MODE: 'server',
    PHONE_SCREENING_ENABLED: 'true', PHONE_DIAL_MODE: 'live', PHONE_DIAL_SCOPE: 'all', PHONE_AGENT_NAME: 'phone-agent', PHONE_SIP_TRUNK_ID: 'ST_trunk',
    ASHBY_INTEGRATION_ENABLED: 'true', ASHBY_RUNTIME_ENABLED: 'true', ASHBY_API_KEY: made, ASHBY_WEBHOOK_SECRET: made, ASHBY_PHONE_PARSING_ENABLED: 'true',
    ASHBY_ROUTING_LANES: 'on', ASHBY_PROGRESS_ENABLED: 'true', ASHBY_MAX_RPS: '1000',
    LIVEKIT_URL: 'wss://livekit.test', LIVEKIT_API_KEY: 'made-up', LIVEKIT_API_SECRET: made,
    R1_LIVEKIT_URL: 'wss://r1.livekit.test', R1_LIVEKIT_API_KEY: 'made-up', R1_LIVEKIT_API_SECRET: made, R1_ENABLED: 'true',
    HIKU_ENABLED: 'true', HIKU_CHAT_MODEL: 'some-model', DEEPSEEK_MODEL: 'some-model', HIKU_PILOT_USER_IDS: '*', HIKU_WRITES_ENABLED: 'true', HIKU_LIVE_EDITS_ENABLED: 'true',
    HIKU_ASHBY_GO_LIVE_ENABLED: 'true', HIKU_LEXY_GO_LIVE_ENABLED: 'true', HIKU_DIALLER_CONTROL_ENABLED: 'true', HIKU_DIALLER_RESUME_ENABLED: 'true', HIKU_REPORTS_ENABLED: 'true',
    HIKU_DB_QUERY_ENABLED: 'true', HIKU_ASHBY_READ_ENABLED: 'true', HIKU_ASHBY_WRITE_ENABLED: 'true', HIKU_REVIEWS_ENABLED: 'true', HIKU_BUCKETS_ENABLED: 'true',
  });
});

type Person = 'viewer' | 'shared' | 'admin' | 'interviewer' | 'off';
const PEOPLE = ['viewer', 'shared', 'admin', 'interviewer', 'off'] as const;
const OFF = '0000000f-0000-4000-8000-00000000000f';
const ID: Record<Person, string> = { viewer: USERS.viewer, shared: USERS.shared, admin: USERS.admin, interviewer: USERS.interviewer, off: OFF };
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKENS = Object.fromEntries(PEOPLE.map((p) => [p, `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: ID[p], session_id: ID[p].replace(/^0{7}/, '5555555'), aal: 'aal2' })}.signature`])) as Record<Person, string>;
const getUser: TokenVerifier = async (token) => {
  const p = PEOPLE.find((k) => TOKENS[k] === token);
  if (!p) return { data: { user: null }, error: { message: 'invalid' } };
  return { data: { user: { id: ID[p], email: `${p}.person@dexity.com`, email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null };
};
const resolveAccess = async (userId: string): Promise<AccessResolution> => {
  if (userId === USERS.admin) return { ok: true, role: 'admin', active: true };
  if (userId === USERS.viewer) return { ok: true, role: 'viewer', active: true };
  if (userId === USERS.interviewer) return { ok: true, role: 'interviewer', active: true };
  if (userId === OFF) return { ok: true, role: 'interviewer', active: false } as AccessResolution;
  return { ok: false, status: 403 };
};

/** What the request looked like to the route's own handler; null when no handler was reached. */
let seen: { headers: Record<string, unknown>; raw: string[]; role: unknown; marked: boolean } | null = null;
const audits: Array<{ event: string; userId: string | null; userRole: string | null; path: string; correlationId: string | null; metadata: Record<string, unknown> }> = [];
const written: string[] = [];
let app: Express;
let rt: HikuRuntimeHandle;
let server: http.Server;
let port = 0;

/** A job with an id of the form Ashby really uses, which Hiku's writer asks for. */
const JOB = '30000000-0000-4000-8000-0000000000aa';
/** Ashby, much as in access-matrix.test.ts. */
function ashby(path: string, body: Record<string, unknown>): unknown {
  switch (path.slice(1)) {
    case 'job.list': return ['job-mine', JOB].map((id) => ({ id, title: 'Advisor', status: 'Open', confidential: false }));
    case 'jobInterviewPlan.info': return { interviewPlanId: 'plan', stages: [{ id: 'stage-ai', title: 'AI screening', type: 'Active', orderInInterviewPlan: 1 }] };
    case 'feedbackFormDefinition.info': return { id: body.feedbackFormDefinitionId, title: 'Form', formDefinition: { sections: [] } };
    case 'candidate.info': return { id: body.id, name: 'Ashby person', applicationIds: [idOf('application', 'mine')], primaryEmailAddress: { value: ['ashby.person', 'candidate.example'].join('@') } };
    case 'application.info': return { id: body.applicationId, status: 'Active', job: { id: JOB, title: 'Advisor' }, candidate: { id: 'ashby-person' }, currentInterviewStage: { id: 'stage-ai' } };
    default: return [];
  }
}

beforeAll(async () => {
  const realFetch = globalThis.fetch;
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const u = new URL(String(url instanceof globalThis.Request ? url.url : url));
    if (u.pathname !== '/job.list') matrixDb.note('outside', `${init?.method ?? 'GET'} ${u.origin}${u.pathname}`);
    return new Response(JSON.stringify({ success: true, results: ashby(u.pathname, JSON.parse(String(init?.body ?? '{}'))), moreDataAvailable: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { written.push(a.map((x) => (x instanceof Error ? `${x.stack}` : JSON.stringify(x))).join(' ')); });
  for (const out of [process.stdout, process.stderr]) vi.spyOn(out, 'write').mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true; }) as never);

  rt = createHikuRuntime({
    env: process.env, supabase: supabase as never, makeDriver: () => new ScriptedDriver([]), fetchImpl: realFetch, port: () => port, machineId: 'tickets',
    log: (...a: unknown[]) => { written.push(JSON.stringify(a)); },
  })!;
  app = createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173', hiku: rt,
    authDeps: { getUser, resolveAccess, resolveShared: async (id: string) => ({ status: 'ok', hasRole: id === OFF }) } as never,
    auditSinkOverride: (e: (typeof audits)[number]) => { audits.push(e); },
  } as never) as Express;
  const walk = (stack: any[]): void => {
    for (const layer of stack) {
      if (layer.route) {
        const last = layer.route.stack[layer.route.stack.length - 1];
        const handle = last.handle;
        last.handle = (req: Request, ...rest: unknown[]) => {
          seen = { headers: { ...req.headers }, raw: [...req.rawHeaders], role: req.authUser?.appRole, marked: cameThroughHiku(req) };
          return handle(req, ...rest);
        };
      } else if (layer.name === 'router') walk(layer.handle.stack);
    }
  };
  walk((app as any)._router.stack);
  server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;
}, 120_000);

afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  await rt.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(() => { vi.setSystemTime(new Date(NOW)); world('interviewer'); });

function world(person: Person, key = '', owner: Owner = 'mine', extra: typeof RPC = {}): void {
  const tables = buildTables(ID[person]);
  CASES[key]?.world?.(tables, (kind, o = owner) => idOf(kind, o), owner);
  Object.assign(matrixDb, { files: FILES, defaults: { ...DEFAULTS, hiku_reports: { generated_at: NOW } }, whoIs: getUser });
  matrixDb.begin(tables, { ...RPC, hiku_read_query: { rows: [{ count_all: 3, count_distinct_id: 3 }], more: false, cut: false }, ...CASES[key]?.rpc, ...extra });
  resetCandidateListReadiness();
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  audits.length = 0;
  written.length = 0;
  seen = null;
}

const settle = async () => {
  for (let quiet = 0, n = matrixDb.calls.length; quiet < 4;) {
    await new Promise((r) => setImmediate(r));
    if (matrixDb.calls.length === n) quiet += 1; else { quiet = 0; n = matrixDb.calls.length; }
  }
};

/** Whose request it was is left out, so an admin's record and an interviewer's can be compared. */
const anyone = (text: string): string => text.replace(/<user:(admin|interviewer)>/g, '<caller>').replaceAll(USERS.admin, '<caller>').replaceAll(USERS.interviewer, '<caller>');

/** One listed or tool route, as access-matrix.test.ts calls it, with a ticket when `ticket` says so. */
async function call(key: string, person: Person, ticket: boolean, owner: Owner = ownersOf(key)[0]!) {
  const spec = CASES[key] ?? {};
  world(person, key, owner);
  const [method, template] = key.split(' ') as [string, string];
  const id: Id = (kind, o = owner) => idOf(kind, o);
  const path = template.replace(/:(\w+)/g, (_a, name: string) => {
    const kind = spec.params?.[name] ?? paramKind(template, name);
    return kind.startsWith('=') ? kind.slice(1) : id(kind as Kind);
  });
  const query = typeof spec.query === 'function' ? spec.query(id) : spec.query;
  const target = `${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  let r = (request(app) as any)[method.toLowerCase()](target).set('Authorization', `Bearer ${TOKENS[person]}`);
  if (ticket) {
    const issued = issueHikuTicket({ userId: ID[person], method, template, target });
    if (!issued) throw new Error(`no ticket for ${key}`);
    r = r.set(HIKU_TICKET_HEADER, issued.value);
  }
  if (method !== 'GET') r = r.send((typeof spec.body === 'function' ? spec.body(id) : spec.body) ?? {});
  const res = await r;
  await settle();
  return {
    status: res.status as number, ran: seen !== null,
    answer: anyone(describeBody(res.status, res.headers['content-type'] ?? '', res.body, res.text ?? '', NAMES).join('\n')),
    calls: anyone(describeCalls(matrixDb.calls, NAMES).join('\n')),
  };
}

const LISTED = HIKU_TICKET_ROUTES.map((r) => `${r.method} ${r.template}`);
/** The routes that give a person access, change a role or hand records over. */
const USER_ACCESS = [
  'GET /api/admin/allowlist', 'POST /api/admin/allowlist', 'PATCH /api/admin/allowlist/:id', 'POST /api/admin/allowlist/:id/handover',
  'GET /api/admin/members', 'PATCH /api/admin/members/:userId',
];

describe('the list of routes a ticket can be for', () => {
  it('is exactly the admin-only routes Ask Hiku\'s tools call: a tool on a new admin-only route fails here', async () => {
    const adminOnly: string[] = [];
    for (const key of [...new Set(HIKU_ALL_TOOL_ROUTES.map((r) => `${r.method} ${r.template}`))]) {
      const admin = await call(key, 'admin', false);
      const interviewer = await call(key, 'interviewer', false);
      expect([401, 403], `${key} as an admin`).not.toContain(admin.status);
      if (interviewer.status !== admin.status) {
        expect([403, 404], `${key} as an interviewer`).toContain(interviewer.status);
        adminOnly.push(key);
      }
    }
    expect(adminOnly.sort(), 'a route an Ask Hiku tool calls refuses an interviewer: decide whether it belongs in HIKU_TICKET_ROUTES').toEqual([...LISTED].sort());
  }, 120_000);

  it('cannot be changed at run time, holds each route once, and holds no route about who may use HIKU', () => {
    expect(Object.isFrozen(HIKU_TICKET_ROUTES) && HIKU_TICKET_ROUTES.every((r) => Object.isFrozen(r))).toBe(true);
    expect(new Set(LISTED).size).toBe(LISTED.length);
    expect(LISTED.filter((key) => USER_ACCESS.includes(key) || /allowlist|members|handover|quota|session/.test(key))).toEqual([]);
  });

  it('no ticket is issued for any other route, for a path that is not the route\'s, or for nobody', () => {
    for (const key of USER_ACCESS) {
      const [method, template] = key.split(' ') as [string, string];
      expect(issueHikuTicket({ userId: ID.interviewer, method, template, target: template }), key).toBeNull();
    }
    const audit = { userId: ID.interviewer, method: 'GET', template: '/api/admin/audit' };
    expect(issueHikuTicket({ ...audit, method: 'POST', target: '/api/admin/audit' })).toBeNull();
    expect(issueHikuTicket({ ...audit, target: '/api/admin/allowlist' })).toBeNull();
    expect(issueHikuTicket({ ...audit, target: '/api/admin/audit/../allowlist' })).toBeNull();
    expect(issueHikuTicket({ ...audit, userId: '', target: '/api/admin/audit' })).toBeNull();
  });
});

describe('a good ticket', () => {
  it.each(LISTED)('%s: refused without one, the admin\'s own answer with one', async (key) => {
    for (const owner of ownersOf(key)) {
      const bare = await call(key, 'interviewer', false, owner);
      expect([403, 404], 'without a ticket').toContain(bare.status);
      expect(bare.calls, 'nothing is read or written without one').not.toMatch(/^(read|function|insert|update|delete|outside)/m);
      const admin = await call(key, 'admin', false, owner);
      const interviewer = await call(key, 'interviewer', true, owner);
      expect(interviewer).toEqual(admin);
      expect(seen).toMatchObject({ role: 'interviewer', marked: true });
    }
  });

  it('never reaches the handler, a log, an audit row or the answer', async () => {
    const halt = '/api/phone/halt';
    const issued = issueHikuTicket({ userId: ID.interviewer, method: 'POST', template: halt, target: halt })!;
    const res = await send('post', halt, 'interviewer', issued.value).send({ reason: 'operator_pause' });
    await settle();
    expect(res.status).toBe(200);
    expect(seen!.headers).not.toHaveProperty(HIKU_TICKET_HEADER);
    const everything = JSON.stringify([seen, audits, written, matrixDb.calls, res.body, res.headers]);
    expect(audits.length).toBeGreaterThan(0);
    for (const part of [issued.value, ...issued.value.split('.')]) expect(everything).not.toContain(part);
    expect(everything.toLowerCase()).not.toContain(HIKU_TICKET_HEADER);
  });

  it('the audit row has the person\'s real role, says it came through Ask Hiku and names the tool call; an admin\'s own row is as before', async () => {
    const halt = '/api/phone/halt';
    const callId = 'f0000000-0000-4000-8000-000000000001';
    const issued = issueHikuTicket({ userId: ID.interviewer, method: 'POST', template: halt, target: halt })!;
    await send('post', halt, 'interviewer', issued.value).set('x-correlation-id', callId).send({ reason: 'operator_pause' });
    const row = audits.find((a) => a.event === 'resource.update')!;
    expect(row).toMatchObject({ userId: ID.interviewer, userRole: 'interviewer', correlationId: callId, metadata: { via: 'ask_hiku' } });
    audits.length = 0;
    await send('post', halt, 'admin').set('x-correlation-id', callId).send({ reason: 'operator_pause' });
    const direct = audits.find((a) => a.event === 'resource.update')!;
    expect(direct).toMatchObject({ userId: ID.admin, userRole: 'admin', correlationId: null });
    expect(direct.metadata).not.toHaveProperty('via');
  });
});

const AUDIT = '/api/admin/audit';
const TARGET = `${AUDIT}?limit=5`;
const issue = (want: Partial<Parameters<typeof issueHikuTicket>[0]> = {}) => issueHikuTicket({ userId: ID.interviewer, method: 'GET', template: AUDIT, target: TARGET, ...want })!;
function send(method: 'get' | 'post' | 'patch', target: string, person: Person, ticket?: string): request.Test {
  const r = request(app)[method](target).set('Authorization', `Bearer ${TOKENS[person]}`);
  return ticket === undefined ? r : r.set(HIKU_TICKET_HEADER, ticket);
}
/** The refusal an interviewer gets with no ticket at all. */
async function refused(r: request.Test): Promise<void> {
  seen = null;
  const res = await r;
  expect([res.status, res.body.error?.type]).toEqual([403, 'authorization_error']);
  expect(seen, 'the handler ran').toBeNull();
}

describe('a ticket that is not good for the request does nothing', () => {
  it('the control: the same request with its own ticket is answered', async () => {
    expect((await send('get', TARGET, 'interviewer', issue().value)).status).toBe(200);
    await refused(send('get', TARGET, 'interviewer'));
  });

  it('forged: made up, malformed, or the public half of a real one with another secret half', async () => {
    const real = issue().value;
    const [id, half] = real.split('.') as [string, string];
    const other = issue().value.split('.')[1]!;
    for (const value of ['', 'x', `${'A'.repeat(22)}.${'A'.repeat(43)}`, id, half, `${id}.`, `${real}x`, `${real}, ${real}`, `${id}.${other}`]) await refused(send('get', TARGET, 'interviewer', value));
    // The guess at the secret half used the ticket up: the real one is worth nothing now.
    await refused(send('get', TARGET, 'interviewer', real));
  });

  it('used once already, or withdrawn when its request ended', async () => {
    const once = issue().value;
    expect((await send('get', TARGET, 'interviewer', once)).status).toBe(200);
    await refused(send('get', TARGET, 'interviewer', once));
    const gone = issue();
    gone.release();
    await refused(send('get', TARGET, 'interviewer', gone.value));
  });

  it('two at the same moment: one is answered', async () => {
    const { value } = issue();
    const both = await Promise.all([send('get', TARGET, 'interviewer', value), send('get', TARGET, 'interviewer', value)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
  });

  it('too late', async () => {
    expect(HIKU_TICKET_TTL_MS).toBeGreaterThan(HIKU_LOOPBACK_TIMEOUT_MS);
    expect(HIKU_TICKET_TTL_MS).toBeLessThanOrEqual(30_000);
    const nearly = issue().value;
    const late = issue().value;
    vi.setSystemTime(Date.parse(NOW) + HIKU_TICKET_TTL_MS - 1);
    expect((await send('get', TARGET, 'interviewer', nearly)).status).toBe(200);
    vi.setSystemTime(Date.parse(NOW) + HIKU_TICKET_TTL_MS);
    await refused(send('get', TARGET, 'interviewer', late));
  });

  it('for another path, method or query string, and it is used up by the attempt', async () => {
    const halt = '/api/phone/halt';
    const wrong: Array<[string, () => request.Test, string]> = [];
    const attempt = (what: string, value: string, r: () => request.Test) => { wrong.push([what, r, value]); };
    const a = issue().value; attempt('another listed path', a, () => send('get', '/api/admin/r1/usage', 'interviewer', a));
    const b = issue().value; attempt('another query', b, () => send('get', `${AUDIT}?limit=6`, 'interviewer', b));
    const c = issue().value; attempt('no query', c, () => send('get', AUDIT, 'interviewer', c));
    const d = issue().value; attempt('an added query', d, () => send('get', `${TARGET}&x=1`, 'interviewer', d));
    const e = issue().value; attempt('the same path spelled another way', e, () => send('get', '/api/admin/AUDIT?limit=5', 'interviewer', e));
    const f = issue().value; attempt('a trailing slash', f, () => send('get', `${AUDIT}/?limit=5`, 'interviewer', f));
    for (const [, r] of wrong) await refused(r());
    for (const [, , value] of wrong) await refused(send('get', TARGET, 'interviewer', value));
    const get = issue({ template: '/api/integrations/ashby/mission-control/jobs', target: '/api/integrations/ashby/mission-control/jobs' }).value;
    await refused(send('post', halt, 'interviewer', get).send({ reason: 'operator_pause' }));
    const metric = '/api/scorecards/metrics';
    const post = issue({ method: 'POST', template: metric, target: metric }).value;
    expect((await send('get', metric, 'interviewer', post)).status).toBe(200); // open to an interviewer anyway
    expect(seen!.marked).toBe(false);
    await refused(send('post', metric, 'interviewer', post).send({}));
  });

  it('another record on the same route', async () => {
    const pause = (o: Owner) => `/api/integrations/ashby/mission-control/mappings/${idOf('mapping', o)}/pause`;
    const value = issue({ method: 'POST', template: '/api/integrations/ashby/mission-control/mappings/:id/pause', target: pause('mine') }).value;
    await refused(send('post', pause('other'), 'interviewer', value).send({}));
  });

  it('issued to somebody else', async () => {
    await refused(send('get', TARGET, 'interviewer', issue({ userId: ID.admin }).value));
    await refused(send('get', TARGET, 'interviewer', issue({ userId: USERS.someone }).value));
  });

  it('a route about who may use HIKU stays shut, whatever ticket is shown', async () => {
    for (const key of USER_ACCESS) {
      const [method, template] = key.split(' ') as [string, string];
      const target = template.replace(/:\w+/, idOf('entry', 'own'));
      await refused(send(method.toLowerCase() as 'get', target, 'interviewer', issue().value));
      await refused(send(method.toLowerCase() as 'get', target, 'interviewer'));
    }
  });

  it('is only ever a header: not a query, a body field or a cookie', async () => {
    const { value } = issue();
    await refused(send('get', `${TARGET}&${HIKU_TICKET_HEADER}=${value}`, 'interviewer'));
    await refused(send('get', TARGET, 'interviewer').set('cookie', `${HIKU_TICKET_HEADER}=${value}`));
  });

  it('with too many alive none is issued, and the late ones make room', () => {
    const made = Array.from({ length: HIKU_TICKET_MAX_LIVE + 1 }, () => issue());
    expect(made.at(-1)).toBeNull();
    vi.setSystemTime(Date.parse(NOW) + HIKU_TICKET_TTL_MS + 1);
    const after = issue();
    expect(after).not.toBeNull();
    after.release();
  });
});

describe('who a ticket counts for', () => {
  const plain = { viewer: '/api/roles', shared: '/api/candidates', admin: '/api/roles' } as const;

  it.each(['viewer', 'shared', 'off'] as const)('%s: the same answer with a ticket in their name as without, and it is used up', async (person) => {
    for (const [method, target, template] of [['get', TARGET, AUDIT], ['post', '/api/phone/halt', '/api/phone/halt']] as const) {
      const bare = await send(method, target, person);
      expect([401, 403]).toContain(bare.status);
      const { value } = issue({ userId: ID[person], method: method.toUpperCase(), template, target });
      seen = null;
      const shown = await send(method, target, person, value);
      expect([shown.status, shown.body.error]).toEqual([bare.status, bare.body.error]);
      expect(seen).toBeNull();
    }
  });

  it('a stolen interviewer\'s ticket is no use to a viewer or the shared viewer, and is spent', async () => {
    for (const person of ['viewer', 'shared'] as const) {
      const { value } = issue();
      expect((await send('get', TARGET, person, value)).status).toBe(403);
      await refused(send('get', TARGET, 'interviewer', value));
    }
  });

  it.each(['viewer', 'shared', 'admin'] as const)('%s: the header is taken off a request they may make', async (person) => {
    seen = null;
    await send('get', plain[person], person, issue({ userId: ID[person] }).value);
    if (seen === null) return expect(person).toBe('shared'); // the list may be refused before its handler; nothing saw the header
    expect((seen as { headers: object }).headers).not.toHaveProperty(HIKU_TICKET_HEADER);
    expect((seen as { raw: string[] }).raw.map((h) => h.toLowerCase())).not.toContain(HIKU_TICKET_HEADER);
    expect((seen as { marked: boolean }).marked).toBe(false);
  });

  it('the step itself refuses a switched-off, shared or other-role user, even one sign-in let through', () => {
    const person = { id: ID.interviewer, appRole: 'interviewer', active: true } as AuthUser;
    const marks = (user: AuthUser | undefined) => {
      const req = { headers: { [HIKU_TICKET_HEADER]: issue().value }, rawHeaders: [], method: 'GET', originalUrl: TARGET, authUser: user } as unknown as Request;
      hikuTicketGate(req, undefined as never, () => undefined);
      return cameThroughHiku(req);
    };
    expect(marks(person)).toBe(true);
    for (const patch of [{ active: false }, { active: undefined }, { shared: true }, { appRole: 'viewer' }, { appRole: 'admin' }, { appRole: null }]) expect(marks({ ...person, ...patch } as AuthUser), JSON.stringify(patch)).toBe(false);
    expect(marks(undefined)).toBe(false);
  });
});

// ── Ask Hiku's tools, over real loopback requests to the app above ──

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

async function runTool(person: 'admin' | 'interviewer', name: string, args: Record<string, unknown>, part: 'handler' | 'preview' = 'handler') {
  // Calling runs, so that pausing it is a change.
  world(person, '', 'mine', { phone_backlog: { ...(RPC.phone_backlog as object), admission: { control_present: true, halted: false, halt_reason: null } } });
  const access = { role: person, capabilities: rt.config.capabilities } as const;
  const checked = rt.registry.check({ tool: name, args }, access);
  if (!checked.ok) throw new Error(`${name} as ${person}: ${checked.code}`);
  const turnId = idOf('entry', 'own');
  for (const turn of matrixDb.tables.hiku_turns!) Object.assign(turn, { state: 'running', machine_id: 'tickets' });
  rt.routes.openTurn(turnId, { token: TOKENS[person], userId: ID[person], clientIp: null });
  const notices: string[] = [];
  const ctx: HikuToolContext = {
    userId: ID[person], role: person, conversationId: idOf('thing', 'own'), turnId, step: 1, idx: 0, callId: 'f0000000-0000-4000-8000-000000000001',
    signal: new AbortController().signal, notice: async (text) => { notices.push(text); }, guard: () => undefined,
  };
  try {
    const run = checked.def as unknown as Record<string, (a: unknown, c: HikuToolContext) => Promise<any>>;
    const result = await run[part]!(checked.args, ctx);
    const shaped = result?.status === 'ok' && typeof run.shape === 'function' ? (run.shape as any)(result.raw, checked.args) : null;
    await settle();
    return { result, notices, same: anyone(JSON.stringify([result, shaped, notices])).replace(UUID_RE, '<id>'), calls: anyone(describeCalls(matrixDb.calls, NAMES).filter((l) => !l.startsWith('audit')).join('\n')) };
  } finally {
    rt.routes.closeTurn(turnId);
  }
}

const day = NOW.slice(0, 10);
describe('Ask Hiku for an interviewer', () => {
  it('has the admin\'s list of tools, all of it', () => {
    const list = (role: 'admin' | 'interviewer' | 'viewer') => rt.registry.enabledFor({ role, capabilities: rt.config.capabilities } as never);
    expect(list('interviewer')).toEqual(list('admin'));
    expect(list('interviewer').length).toBeGreaterThan(50);
    expect(list('viewer')).toEqual([]);
  });

  it('has it on the continuous engine as well, the document tools and the one-day report among them', async () => {
    const live = createHikuRuntime({
      env: { ...process.env, HIKU_ENGINE: 'continuous', HIKU_DOCUMENTS_ENABLED: 'true' }, supabase: supabase as never,
      makeTurnDriver: () => new ScriptedTurnDriver([]), port: 1, machineId: 'tickets-continuous', log: () => undefined,
    })!;
    try {
      const list = (role: 'admin' | 'interviewer' | 'viewer') => live.registry.enabledFor({ role, capabilities: live.config.capabilities } as never);
      expect(list('interviewer')).toEqual(list('admin'));
      expect(list('interviewer')).toEqual(expect.arrayContaining(['doc.create', 'doc.get', 'doc.update', 'report.daily_funnel']));
      expect(list('viewer')).toEqual([]);
    } finally {
      await live.stop();
    }
  });

  it.each<[string, string, Record<string, unknown>, ('handler' | 'preview')?]>([
    ['the agents', 'agents.list', {}],
    ['a candidate read, somebody else\'s', 'candidate.brief', { candidate_id: idOf('candidate', 'other') }],
    ['a candidate read, nobody\'s', 'candidate.brief', { candidate_id: idOf('candidate', 'nobody') }],
    ['a transcript read, somebody else\'s', 'candidate.transcript', { candidate_id: idOf('candidate', 'other') }],
    ['a database read', 'db.query', { from: 'candidates', select: [{ agg: 'count' }] }],
    ['an Ashby read', 'ashby.read', { op: 'jobs' }],
    ['the Ashby job list', 'ashby.list_jobs', {}],
    ['the audit list', 'audit.recent', { limit: 5 }],
    ['the recordings\' health', 'recordings.health', {}],
    ['an Ashby change, its card', 'ashby.pause_mapping', { mapping_id: idOf('mapping', 'other') }, 'preview'],
    ['an Ashby change, after Confirm', 'ashby.pause_mapping', { mapping_id: idOf('mapping', 'other') }],
    ['pausing all calling, its card', 'dialler.pause_all', { reason: 'operator_pause' }, 'preview'],
    ['pausing all calling, after Confirm', 'dialler.pause_all', { reason: 'operator_pause' }],
    ['a report over every job', 'report.job_week', { from: day, to: day }],
    ['a one-day report', 'report.daily_funnel', { day }],
    ['an email draft', 'ashby.email_draft', { candidate_id: idOf('candidate', 'other'), subject: 'Next step', body: 'Hello, are you free tomorrow?' }],
    ['the change list', 'changes.list', {}],
  ])('%s: the admin\'s result', async (_what, name, args, part) => {
    const admin = await runTool('admin', name, args, part);
    const interviewer = await runTool('interviewer', name, args, part);
    expect(interviewer.same).toBe(admin.same);
    expect(interviewer.calls).toBe(admin.calls);
    // A real answer, not the same refusal twice.
    for (const { result } of [admin, interviewer]) expect(part === 'preview' ? typeof result.preview : result.status).toBe(part === 'preview' ? 'object' : 'ok');
  });
});
