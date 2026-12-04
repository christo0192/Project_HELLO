/**
 * M039, M12 — default deny, proven over the REAL route table.
 *
 * A shared viewer (an organisation Google sign-in with no app role) holds a
 * token the shared routes accept. This suite walks every method+path the real
 * app registers (Express router-stack introspection, the walker of
 * contract-openapi.test.ts) outside /api/shared and sends that token:
 *
 *   - a route behind recruiter authentication (an anonymous call gets the
 *     middleware's 401) must answer the shared viewer 403 `authorization_error`,
 *     with no database read: the token gets exactly what an outside account gets;
 *   - a route with its own boundary (public by exact path, worker secret,
 *     webhook signature, candidate link token) must answer the shared viewer
 *     what it answers an anonymous caller (a worker door may say 403 for the
 *     wrong bearer where it says 401 for none): the token adds nothing.
 *
 * The walk must be non-trivial (more than 150 routes behind recruiter auth), so
 * an empty or broken walker cannot pass. Every other method on the three shared
 * paths falls through to recruiter authentication too. And a staff token works on
 * a sample of staff routes with the shared router mounted, without the shared
 * gate ever being consulted.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import type { AccessResolution, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import type { SharedAccessResolver } from '../lib/shared-viewer.js';

const dbCalls: string[] = [];

/** Chainable, awaitable Supabase double: every read answers no rows, and every call is recorded. */
function chain(value: unknown): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  const methods = [
    'select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not',
    'or', 'filter', 'match', 'like', 'ilike', 'contains', 'order', 'limit', 'range', 'single', 'maybeSingle',
    'returns', 'abortSignal', 'csv', 'throwOnError',
  ];
  for (const m of methods) c[m] = () => chain(value);
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
  return c;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => { dbCalls.push(`from:${table}`); return chain({ data: null, error: null }); },
    rpc: (fn: string) => { dbCalls.push(`rpc:${fn}`); return chain({ data: null, error: null }); },
    storage: { from: () => { dbCalls.push('storage'); return chain({ data: null, error: { message: 'no storage' } }); } },
    auth: { getUser: async () => { dbCalls.push('auth.getUser'); return { data: { user: null }, error: { message: 'no' } }; } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const VIEWER_ID = '1a1a1a1a-1111-4111-8111-111111111111';
const STAFF_ID = '2b2b2b2b-2222-4222-8222-222222222222';
const UUID = '00000000-0000-4000-8000-000000000001';

function jwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(claims)}.c2lnbmF0dXJlLXRlc3Q`;
}
const VIEWER_TOKEN = jwt({ sub: VIEWER_ID, session_id: '5e5e5e5e-1111-4111-8111-111111111111', aal: 'aal1' });
const STAFF_TOKEN = jwt({ sub: STAFF_ID, session_id: '5e5e5e5e-2222-4222-8222-222222222222', aal: 'aal1' });

const getUser: TokenVerifier = async (token) => {
  if (token === VIEWER_TOKEN) {
    return { data: { user: { id: VIEWER_ID, email: 'shared.viewer@dexity.com', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null };
  }
  if (token === STAFF_TOKEN) {
    return { data: { user: { id: STAFF_ID, email: 'staff.person@dexity.com', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null };
  }
  return { data: { user: null }, error: { message: 'invalid' } };
};

/** The live rule, as far as these two logins go: only the staff login has an allowlist entry. */
const resolveAccess = async (userId: string): Promise<AccessResolution> =>
  (userId === STAFF_ID ? { ok: true, role: 'admin', active: true } : { ok: false, status: 403 });

function appFor(resolveShared: SharedAccessResolver) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser, resolveAccess },
    auditSinkOverride: async () => {},
    sharedViewDeps: { getUser, resolveShared, now: () => Date.parse('2026-12-04T10:00:00Z'), auditSink: async () => {} },
  });
}

/**
 * Every METHOD path the app registers, `:param` as `{param}` (contract-openapi.test.ts's walker:
 * Express 4 layers carry no path, so a mount is read back from its regexp).
 */
function collectExpressRoutes(app: ReturnType<typeof createApp>): string[] {
  const routes = new Set<string>();
  const normalizePath = (p: string): string =>
    p.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const mountPathFromRegexp = (source: string): string => {
    let s = source.startsWith('^') ? source.slice(1) : source;
    const marker = String.raw`\/?(?=\/|$)`;
    if (s.endsWith(marker)) s = s.slice(0, -marker.length);
    s = s.replace(/\$\s*$/, '');
    return s.replace(/\\\//g, '/');
  };
  const walk = (stack: unknown[], base: string): void => {
    for (const layer of stack as Array<Record<string, any>>) {
      if (!layer) continue;
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods).filter((x) => x !== '_all')) {
          routes.add(`${m.toUpperCase()} ${normalizePath(base + layer.route.path)}`);
        }
      } else if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, base + mountPathFromRegexp(layer.regexp?.source ?? ''));
      }
    }
  };
  walk((app as any)._router?.stack ?? [], '');
  return [...routes].sort();
}

async function send(app: ReturnType<typeof createApp>, method: string, path: string, token?: string): Promise<request.Response> {
  // A fresh limiter store per request: a bucket spent by the previous call must not decide this one.
  setRateLimitStore(new MemoryRateLimitStore());
  const agent = request(app) as unknown as Record<string, (p: string) => request.Test>;
  let req = agent[method.toLowerCase()]!(path);
  if (token) req = req.set('Authorization', `Bearer ${token}`);
  if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') req = req.send({});
  return req;
}

const isMiddleware401 = (res: request.Response) =>
  res.status === 401 && res.body?.error?.type === 'authentication_error' && res.body?.error?.message === 'Authentication required';

beforeAll(() => {
  process.env.RATE_LIMIT_IP = '100000';
  process.env.RATE_LIMIT_DEFAULT = '100000';
  process.env.WORKER_CONTEXT_SECRET = 'default-deny-test-worker-secret-0123456789abcdef';
});

beforeEach(() => {
  dbCalls.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('default deny over the real route table (M12)', () => {
  it('a shared viewer gets nothing from any route outside /api/shared that an outside account does not get', async () => {
    const resolveShared = vi.fn<SharedAccessResolver>(async () => ({ status: 'ok' as const, hasRole: false }));
    const app = appFor(resolveShared);
    const routes = collectExpressRoutes(app);
    const outside = routes.filter((route) => !route.split(' ')[1]!.startsWith('/api/shared/'));

    const staffGated: string[] = [];
    const ownBoundary: string[] = [];
    const failures: string[] = [];
    for (const route of outside) {
      const [method, template] = route.split(' ') as [string, string];
      const path = template.replace(/\{[^}]+\}/g, UUID);

      const anonymous = await send(app, method, path);
      dbCalls.length = 0;
      const shared = await send(app, method, path, VIEWER_TOKEN);

      if (isMiddleware401(anonymous)) {
        staffGated.push(route);
        if (shared.status !== 403 || shared.body?.error?.type !== 'authorization_error') {
          failures.push(`${route}: staff-gated, shared viewer got ${shared.status} ${JSON.stringify(shared.body)}`);
        }
        if (dbCalls.length > 0) failures.push(`${route}: staff-gated, but the shared viewer's request read ${dbCalls.join(', ')}`);
      } else {
        ownBoundary.push(route);
        // The same answer, or a refusal for a refusal: a worker door answers a missing bearer 401
        // and a wrong one 403.
        const bothRefused = [401, 403].includes(anonymous.status) && [401, 403].includes(shared.status);
        if (shared.status !== anonymous.status && !bothRefused) {
          failures.push(`${route}: own boundary, anonymous ${anonymous.status} but shared viewer ${shared.status}`);
        }
      }
      if (shared.status >= 200 && shared.status < 300 && !(anonymous.status >= 200 && anonymous.status < 300)) {
        failures.push(`${route}: the shared viewer got ${shared.status} where an anonymous caller does not`);
      }
    }

    expect(failures).toEqual([]);
    // Non-trivial: the walk really reached the app's routes, most of them behind recruiter auth.
    expect(routes.length).toBeGreaterThan(200);
    expect(staffGated.length).toBeGreaterThan(150);
    expect(staffGated).toContain('GET /api/candidates/{id}');
    expect(staffGated).toContain('GET /api/interview-rounds/{id}/review');
    expect(staffGated).toContain('GET /api/candidates');
    expect(staffGated).toContain('GET /api/me');
    expect(staffGated).toContain('GET /api/impact/summary');
    expect(ownBoundary.length).toBeGreaterThan(0);
    // The shared gate itself was never consulted outside /api/shared.
    expect(resolveShared).not.toHaveBeenCalled();
    // The shared router is mounted, with exactly its three GET routes.
    expect(routes.filter((route) => route.split(' ')[1]!.startsWith('/api/shared/'))).toEqual([
      'GET /api/shared/candidates/{id}',
      'GET /api/shared/interview-rounds/{roundId}',
      'GET /api/shared/me',
    ]);
  }, 120_000);

  it('CONTROL: the check would see a viewer who DID pass recruiter auth (the walk is not vacuous)', async () => {
    const leaky = createApp({
      nodeEnv: 'test',
      webOrigin: 'http://localhost:5173',
      authDeps: { getUser, resolveAccess: async () => ({ ok: true, role: 'viewer', active: true }) },
      auditSinkOverride: async () => {},
      sharedViewDeps: { getUser, resolveShared: async () => ({ status: 'ok' as const, hasRole: false }), auditSink: async () => {} },
    });
    const anonymous = await send(leaky, 'GET', '/api/me');
    const shared = await send(leaky, 'GET', '/api/me', VIEWER_TOKEN);
    expect(isMiddleware401(anonymous)).toBe(true);
    expect(shared.status).toBe(200);
  });

  it('every other method on the three shared paths, and unknown paths under /api/shared, meet recruiter authentication', async () => {
    const resolveShared = vi.fn<SharedAccessResolver>(async () => ({ status: 'ok' as const, hasRole: false }));
    const app = appFor(resolveShared);
    const paths = ['/api/shared/me', `/api/shared/candidates/${UUID}`, `/api/shared/interview-rounds/${UUID}`];
    for (const path of paths) {
      for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const res = await send(app, method, path, VIEWER_TOKEN);
        // OPTIONS is CORS preflight, answered before any route with no data.
        if (method === 'OPTIONS') { expect(res.status, `${method} ${path}`).toBeLessThan(300); expect(res.text ?? '').toBe(''); continue; }
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    }
    for (const path of ['/api/shared', '/api/shared/', '/api/shared/candidates', '/api/shared/candidates/x/extra', `/api/shared/rounds/${UUID}`, '/api/shared/me/extra']) {
      const res = await send(app, 'GET', path, VIEWER_TOKEN);
      expect(res.status, path).toBe(403);
      expect(res.body?.error?.type).toBe('authorization_error');
    }
    expect(resolveShared).not.toHaveBeenCalled();
  });

  it('a staff token works on a sample of staff routes with the shared router mounted, never consulting the shared gate', async () => {
    const resolveShared = vi.fn<SharedAccessResolver>(async () => ({ status: 'denied' as const }));
    const app = appFor(resolveShared);
    const me = await send(app, 'GET', '/api/me', STAFF_TOKEN);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ userId: STAFF_ID, email: 'staff.person@dexity.com', role: 'admin', active: true });
    for (const path of ['/api/roles', `/api/candidates/${UUID}`, `/api/candidates/${UUID}/interview-rounds`, `/api/interview-rounds/${UUID}/review`, `/api/notes?candidate_id=${UUID}`]) {
      const res = await send(app, 'GET', path, STAFF_TOKEN);
      expect([401, 403], `${path} -> ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
    }
    expect(resolveShared).not.toHaveBeenCalled();
    // The same staff login on the shared gate is decided by the shared gate alone.
    const shared = await send(app, 'GET', '/api/shared/me', STAFF_TOKEN);
    expect(shared.status).toBe(403);
    expect(resolveShared).toHaveBeenCalledTimes(1);
    const again = await send(app, 'GET', '/api/me', STAFF_TOKEN);
    expect(again.status).toBe(200);
  });
});
