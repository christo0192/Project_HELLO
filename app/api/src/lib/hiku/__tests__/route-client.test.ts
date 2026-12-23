/**
 * The loopback route client and the per-user loopback limiter (design 3.5, R37): only listed
 * templates, validated parameters, the token held for the turn only and never logged, 429 with no
 * retry, the per-turn and per-user caps, the forwarded client address, transport limits.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HikuLoopbackLimiter } from '../loopback-limiter.js';
import { HIKU_READ_ROUTES, HikuRouteClient } from '../route-client.js';
import { HIKU_TICKET_HEADER, HIKU_TICKET_ROUTES } from '../../hiku-ticket.js';
import { HIKU_ALL_TOOL_ROUTES } from '../tools/tool-set.js';

// Built at run time so no token-shaped literal sits in the repository.
const MARKER = ['bearer', 'marker', 'for', 'this', 'test'].join('-');
const TOKEN = ['header', 'payload', MARKER].join('.');
const USER = '11111111-1111-4111-8111-111111111111';
const ROLE = '44444444-4444-4444-8444-444444444444';
const ctx = (turnId = 'turn-1', callId = '55555555-5555-4555-8555-555555555555') => ({ turnId, userId: USER, callId });

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const seen: Seen[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return answer(String(url), init ?? {});
  });
  return { impl: impl as unknown as typeof fetch, seen };
}

function client(opts: { fetchImpl: typeof fetch; maxPerTurn?: number; limiter?: HikuLoopbackLimiter; timeoutMs?: number; maxResponseBytes?: number }) {
  const c = new HikuRouteClient({ port: 4321, maxPerTurn: opts.maxPerTurn ?? 12, fetchImpl: opts.fetchImpl, limiter: opts.limiter, timeoutMs: opts.timeoutMs, maxResponseBytes: opts.maxResponseBytes });
  c.openTurn('turn-1', { token: TOKEN, userId: USER, clientIp: '203.0.113.9' });
  return c;
}

afterEach(() => vi.restoreAllMocks());

describe('HikuRouteClient: closed routes and parameters', () => {
  it('calls a listed template on loopback with the user token, correlation id and forwarded address', async () => {
    const f = fakeFetch(() => Response.json({ id: ROLE }));
    const c = client({ fetchImpl: f.impl });
    const r = await c.call('GET', HIKU_READ_ROUTES.roleGet.template, { id: ROLE }, undefined, ctx());
    expect(r).toEqual({ status: 'ok', raw: { id: ROLE }, httpStatus: 200 });
    expect(f.seen[0].url).toBe(`http://127.0.0.1:4321/api/roles/${ROLE}`);
    const h = f.seen[0].init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${TOKEN}`);
    // The bare tool-call UUIDv4 (the only form lib/correlation.ts accepts), joinable to hiku_tool_calls.
    expect(h['x-correlation-id']).toBe('55555555-5555-4555-8555-555555555555');
    expect(h['x-forwarded-for']).toBe('203.0.113.9');
    expect(f.seen[0].init.redirect).toBe('error');
    expect(f.seen[0].init.method).toBe('GET');
  });

  it('refuses a route not on the list, and a write method on a read template, without a request', async () => {
    const f = fakeFetch();
    const c = client({ fetchImpl: f.impl });
    expect(await c.call('GET', '/api/admin/audit', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'route_not_allowed' });
    expect(await c.call('PUT', HIKU_READ_ROUTES.roleGet.template, { id: ROLE }, {}, ctx())).toEqual({ status: 'failed', code: 'route_not_allowed' });
    expect(await c.call('GET', `/api/roles/${ROLE}`, {}, undefined, ctx())).toEqual({ status: 'failed', code: 'route_not_allowed' });
    expect(f.seen).toHaveLength(0);
  });

  it('validates every parameter before substitution: path-like, huge, missing and extra values are refused', async () => {
    const f = fakeFetch();
    const c = client({ fetchImpl: f.impl });
    for (const bad of ['../admin/audit', `${ROLE}/../../admin`, '%2e%2e', 'x'.repeat(5000), '', 'not-a-uuid', `${ROLE}?x=1`]) {
      expect(await c.call('GET', HIKU_READ_ROUTES.roleGet.template, { id: bad }, undefined, ctx())).toEqual({ status: 'failed', code: 'invalid_route_param' });
    }
    expect(await c.call('GET', HIKU_READ_ROUTES.roleGet.template, {}, undefined, ctx())).toEqual({ status: 'failed', code: 'invalid_route_param' });
    expect(await c.call('GET', HIKU_READ_ROUTES.roleGet.template, { id: ROLE, extra: 'x' }, undefined, ctx())).toEqual({ status: 'failed', code: 'invalid_route_param' });
    expect(await c.call('GET', HIKU_READ_ROUTES.rolesList.template, { id: ROLE }, undefined, ctx())).toEqual({ status: 'failed', code: 'invalid_route_param' });
    expect(await c.call('GET', HIKU_READ_ROUTES.rolesList.template, {}, { a: 1 }, ctx())).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(f.seen).toHaveLength(0);
  });

  it('opaque parameters: dot segments in any form are refused before fetch could resolve them; a legal id passes', async () => {
    const stages = { method: 'GET' as const, template: '/api/integrations/ashby/mission-control/jobs/:jobId/stages', params: { jobId: 'opaque' as const } };
    const f = fakeFetch();
    const c = new HikuRouteClient({ port: 4321, maxPerTurn: 12, fetchImpl: f.impl, routes: [stages] });
    c.openTurn('turn-1', { token: TOKEN, userId: USER, clientIp: null });
    for (const bad of ['.', '..', '...', '%2e%2e', '.%2e', '%2E.', '..%2f', '_x', '-x', ':x', '.hidden', 'a/b', 'a\\b', 'a b']) {
      expect(await c.call('GET', stages.template, { jobId: bad }, undefined, ctx()), bad).toEqual({ status: 'failed', code: 'invalid_route_param' });
    }
    expect(f.seen).toHaveLength(0);
    expect((await c.call('GET', stages.template, { jobId: 'job_123.v2:x-1' }, undefined, ctx())).status).toBe('ok');
    expect(f.seen[0].url).toBe('http://127.0.0.1:4321/api/integrations/ashby/mission-control/jobs/job_123.v2%3Ax-1/stages');
  });

  it('refuses a call whose final URL path would differ from the path built (defence in depth)', async () => {
    const f = fakeFetch();
    const c = new HikuRouteClient({ port: () => ('1/../x' as unknown as number), maxPerTurn: 12, fetchImpl: f.impl });
    c.openTurn('turn-1', { token: TOKEN, userId: USER, clientIp: null });
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'invalid_args' });
    expect(f.seen).toHaveLength(0);
  });

  it('sends no correlation id when the tool-call id is not a UUIDv4', async () => {
    const f = fakeFetch();
    const c = client({ fetchImpl: f.impl });
    await c.call('GET', '/api/roles', {}, undefined, ctx('turn-1', 'not-a-uuid'));
    expect((f.seen[0].init.headers as Record<string, string>)['x-correlation-id']).toBeUndefined();
  });

  it('rejects a route list entry that is not a fixed /api template', () => {
    expect(() => new HikuRouteClient({ port: 1, maxPerTurn: 1, routes: [{ method: 'GET', template: '/api/roles/:id', params: {} }] })).toThrow(/hiku_route_spec_invalid/);
    expect(() => new HikuRouteClient({ port: 1, maxPerTurn: 1, routes: [{ method: 'GET', template: '/api/../x', params: {} }] })).toThrow(/hiku_route_spec_invalid/);
    expect(() => new HikuRouteClient({ port: 1, maxPerTurn: 1, routes: [{ method: 'GET', template: 'http://evil/api', params: {} }] })).toThrow(/hiku_route_spec_invalid/);
  });
});

describe('HikuRouteClient: the token', () => {
  it('needs an open session for the turn and the same user; closing forgets the token', async () => {
    const f = fakeFetch();
    const c = client({ fetchImpl: f.impl });
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx('turn-2'))).toEqual({ status: 'failed', code: 'no_session' });
    expect(await c.call('GET', '/api/roles', {}, undefined, { ...ctx(), userId: '22222222-2222-4222-8222-222222222222' })).toEqual({ status: 'failed', code: 'no_session' });
    c.closeTurn('turn-1');
    expect(c.hasSession('turn-1')).toBe(false);
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'no_session' });
    expect(f.seen).toHaveLength(0);
  });

  it('never logs, serialises or returns the token, even on failures', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const writes = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const answers = [
      () => Response.json({ e: 1 }, { status: 500 }),
      () => new Response('not json', { status: 200 }),
      () => { throw new Error(`boom ${TOKEN}`); },
      () => new Response(null, { status: 429, headers: { 'retry-after': '7' } }),
    ];
    const results: unknown[] = [];
    for (const a of answers) {
      const c = client({ fetchImpl: fakeFetch(a).impl });
      results.push(await c.call('GET', '/api/roles', {}, undefined, ctx()));
      results.push(JSON.stringify(c), String(c));
    }
    const everything = JSON.stringify(results) + spies.map((s) => JSON.stringify(s.mock.calls)).join('') + JSON.stringify(writes.mock.calls);
    expect(everything).not.toContain(MARKER);
    expect(everything).not.toContain(TOKEN);
  });
});

describe('HikuRouteClient: a call deadline (S4 review M1b)', () => {
  it('a deadline that fires aborts the request in flight and answers timeout', async () => {
    let aborted = false;
    const impl = (async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    })) as unknown as typeof fetch;
    const c = client({ fetchImpl: impl });
    const deadline = new AbortController();
    const pending = c.call('GET', '/api/roles', {}, undefined, { ...ctx(), deadline: deadline.signal });
    setTimeout(() => deadline.abort(), 20);
    expect(await pending).toEqual({ status: 'failed', code: 'timeout' });
    expect(aborted).toBe(true);
  });
});

describe('HikuRouteClient: 429 and caps', () => {
  it('answers rate_limited on a 429 with Retry-After, never retries, and blocks the rest of the turn', async () => {
    const f = fakeFetch(() => new Response('{}', { status: 429, headers: { 'retry-after': '12' } }));
    const c = client({ fetchImpl: f.impl });
    // httpStatus 429: the route answered (the request was sent); a local refusal carries none.
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'rate_limited', retryAfterS: 12, httpStatus: 429 });
    expect(f.seen).toHaveLength(1);
    expect(await c.call('GET', '/api/phone/health', {}, undefined, ctx())).toEqual({ status: 'rate_limited' });
    expect(f.seen).toHaveLength(1);
  });

  it('enforces HIKU_MAX_LOOPBACK_PER_TURN: the request past the cap is refused and never sent', async () => {
    const f = fakeFetch();
    const c = client({ fetchImpl: f.impl, maxPerTurn: 3 });
    for (let i = 0; i < 3; i += 1) expect((await c.call('GET', '/api/roles', {}, undefined, ctx())).status).toBe('ok');
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'loopback_limit' });
    expect(f.seen).toHaveLength(3);
  });

  it('the per-user limiter refuses the 61st request in a rolling minute across turns, then frees up (slice 1 review: was 31st)', async () => {
    let now = 1_000_000;
    const limiter = new HikuLoopbackLimiter({ clock: () => now });
    const f = fakeFetch();
    const c = new HikuRouteClient({ port: 1, maxPerTurn: 12, fetchImpl: f.impl, limiter });
    let sent = 0;
    for (let t = 0; t < 6; t += 1) {
      c.openTurn(`t${t}`, { token: TOKEN, userId: USER, clientIp: null });
      for (let i = 0; i < 10; i += 1) {
        expect((await c.call('GET', '/api/roles', {}, undefined, ctx(`t${t}`))).status).toBe('ok');
        sent += 1;
      }
    }
    c.openTurn('t6', { token: TOKEN, userId: USER, clientIp: null });
    const refused = await c.call('GET', '/api/roles', {}, undefined, ctx('t6'));
    expect(refused).toEqual({ status: 'rate_limited', retryAfterS: 60 });
    expect(f.seen).toHaveLength(sent);
    expect(limiter.remaining(USER)).toBe(0);
    now += 60_001;
    expect((await c.call('GET', '/api/roles', {}, undefined, ctx('t6'))).status).toBe('ok');
  });

  it('a maximal Hiku minute leaves at least 40 of the 100 default tokens to the user (slice 1 review: 60 a minute)', () => {
    const limiter = new HikuLoopbackLimiter({ clock: () => 0 });
    let taken = 0;
    while (limiter.take(USER).ok) taken += 1;
    expect(taken).toBe(60);
    expect(100 - taken).toBeGreaterThanOrEqual(40);
  });

  it('inside a turn a full limiter is waited out while the turn allows; else loopback_limit; cancel stops the wait', async () => {
    const f = fakeFetch();
    const limiter = new HikuLoopbackLimiter({ limit: 1, windowMs: 300 });
    const c = new HikuRouteClient({ port: 1, maxPerTurn: 12, fetchImpl: f.impl, limiter });
    c.openTurn('w1', { token: TOKEN, userId: USER, clientIp: null });
    expect((await c.call('GET', '/api/roles', {}, undefined, { ...ctx('w1'), limiterWaitMs: () => 5_000 })).status).toBe('ok');
    const started = Date.now();
    expect((await c.call('GET', '/api/roles', {}, undefined, { ...ctx('w1'), limiterWaitMs: () => 5_000 })).status).toBe('ok');
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    // Not enough time left in the turn: the engine's last answer step, never a dead-end "slow down".
    expect(await c.call('GET', '/api/roles', {}, undefined, { ...ctx('w1'), limiterWaitMs: () => 100 })).toEqual({ status: 'failed', code: 'loopback_limit' });
    // Cancel stops the wait at once.
    const cancel = new AbortController();
    const waiting = c.call('GET', '/api/roles', {}, undefined, { ...ctx('w1'), limiterWaitMs: () => 5_000, signal: cancel.signal });
    cancel.abort();
    expect(await waiting).toEqual({ status: 'failed', code: 'turn_stopped' });
    // Outside a turn (no wait budget) the answer is rate_limited, as before.
    expect((await c.call('GET', '/api/roles', {}, undefined, ctx('w1'))).status).toBe('rate_limited');
    expect(f.seen).toHaveLength(2);
  });
});

describe('HikuRouteClient: transport', () => {
  it('maps statuses to stable codes and refuses non-JSON answers', async () => {
    const cases: Array<[number, string]> = [[400, 'bad_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [500, 'route_error'], [503, 'unavailable']];
    for (const [status, code] of cases) {
      const c = client({ fetchImpl: fakeFetch(() => Response.json({ error: 'Role not found' }, { status })).impl });
      expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code, httpStatus: status });
    }
    const c = client({ fetchImpl: fakeFetch(() => new Response('<html>', { status: 200 })).impl });
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'bad_response', httpStatus: 200 });
  });

  it('caps the answer size', async () => {
    const c = client({ fetchImpl: fakeFetch(() => new Response(JSON.stringify({ big: 'x'.repeat(5000) }))).impl, maxResponseBytes: 1000 });
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'response_too_large', httpStatus: 200 });
  });

  it('times out and reports a transport failure (a redirect refused by fetch is one)', async () => {
    const hang = fakeFetch((_u, init) => new Promise<Response>((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    const c = client({ fetchImpl: hang.impl, timeoutMs: 30 });
    expect(await c.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'timeout' });
    const redirect = client({ fetchImpl: fakeFetch(() => { throw new TypeError('fetch failed: redirect mode is error'); }).impl });
    expect(await redirect.call('GET', '/api/roles', {}, undefined, ctx())).toEqual({ status: 'failed', code: 'transport_error' });
  });

  it('forwards only a plain IP address', async () => {
    const f = fakeFetch();
    const c = new HikuRouteClient({ port: 1, maxPerTurn: 12, fetchImpl: f.impl });
    c.openTurn('a', { token: TOKEN, userId: USER, clientIp: '1.2.3.4, 5.6.7.8' });
    c.openTurn('b', { token: TOKEN, userId: USER, clientIp: '::ffff:198.51.100.7' });
    await c.call('GET', '/api/roles', {}, undefined, ctx('a'));
    await c.call('GET', '/api/roles', {}, undefined, ctx('b'));
    expect((f.seen[0].init.headers as Record<string, string>)['x-forwarded-for']).toBeUndefined();
    expect((f.seen[1].init.headers as Record<string, string>)['x-forwarded-for']).toBe('198.51.100.7');
  });
});

describe('HikuRouteClient: the one-use ticket (M056)', () => {
  const listed = new Set(HIKU_TICKET_ROUTES.map((r) => `${r.method} ${r.template}`));
  const all = (fetchImpl: typeof fetch) => {
    const c = new HikuRouteClient({ port: 4321, maxPerTurn: 1_000, fetchImpl, routes: HIKU_ALL_TOOL_ROUTES, limiter: { take: () => ({ ok: true }) } as unknown as HikuLoopbackLimiter });
    c.openTurn('turn-1', { token: TOKEN, userId: USER, clientIp: null });
    return c;
  };
  const headersOf = (s: Seen) => s.init.headers as Record<string, string>;

  it('goes on an interviewer\'s call to a listed route and on no other call, a new one each time', async () => {
    const f = fakeFetch();
    const c = all(f.impl);
    const values: string[] = [];
    for (const role of ['interviewer', 'admin', undefined] as const) {
      for (const route of HIKU_ALL_TOOL_ROUTES) {
        const params = Object.fromEntries(Object.keys(route.params).map((name) => [name, ROLE]));
        await c.call(route.method, route.template, params, undefined, { ...ctx(), ...(role ? { role } : {}) });
        const value = headersOf(f.seen.at(-1)!)[HIKU_TICKET_HEADER];
        expect(value !== undefined, `${role} ${route.method} ${route.template}`).toBe(role === 'interviewer' && listed.has(`${route.method} ${route.template}`));
        if (value) values.push(value);
      }
    }
    expect(values.length).toBeGreaterThanOrEqual(listed.size);
    expect(new Set(values).size).toBe(values.length);
  });

  it('is in neither the result nor an error, whatever the request does', async () => {
    let value = '';
    const answers: Array<(init: RequestInit) => Response> = [
      () => Response.json({ ok: true }), () => Response.json({ error: 'forbidden' }, { status: 403 }), () => new Response('', { status: 429 }), () => { throw new Error(value); },
    ];
    for (const answer of answers) {
      const c = all((async (_u: unknown, init: RequestInit) => { value = (init.headers as Record<string, string>)[HIKU_TICKET_HEADER]; return answer(init); }) as unknown as typeof fetch);
      const result = await c.call('GET', '/api/admin/audit', {}, undefined, { ...ctx(), role: 'interviewer' });
      expect(value).toMatch(/^[\w-]{22}\.[\w-]{43}$/);
      expect(JSON.stringify([result, c])).not.toContain(value.split('.')[1]);
    }
  });
});
