/**
 * M039 revision 2: the shared viewer goes through the STAFF pipeline as a scoped, read-only
 * principal (lib/auth.ts `sharedCheck`, lib/shared-viewer.ts `createSharedPrincipalCheck`), and one
 * choke point (lib/shared-viewer-routes.ts) allows it exactly SHARED_VIEWER_ROUTES.
 *
 *   1. A walk over the REAL route table: every method+path outside the allowlist answers the
 *      shared principal 403 with no database read (or, for a route with its own pre-auth boundary,
 *      exactly what an anonymous caller gets); every non-GET on an allowlisted path is 403; the
 *      allowlist is small and every entry is a real mounted GET route.
 *   2. Each allowlisted route answers the shared principal with the status it answers an admin.
 *   3. The auth cases: has_role true, denied, disabled, error, unverified email, outside domain,
 *      odd session id, other callers of resolveFullAuth, the legacy seam.
 *   4. The transcript exception: shared passes, staff viewer and interviewer refused as today.
 *   5. /api/me shapes for staff and shared.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { resolveFullAuth, type AccessResolution, type TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { createDefaultSharedAccessResolver, type SharedAccessResolver, type SharedRpcClient } from '../lib/shared-viewer.js';
import { SHARED_VIEWER_ROUTES, isSharedViewerRoute } from '../lib/shared-viewer-routes.js';

const dbCalls: string[] = [];
/** Rows a table answers (default: none). */
const tableData = new Map<string, unknown>();

function chain(value: unknown): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  const methods = [
    'select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not',
    'or', 'filter', 'match', 'like', 'ilike', 'contains', 'order', 'limit', 'range', 'single', 'maybeSingle',
    'returns', 'abortSignal', 'csv', 'throwOnError',
  ];
  for (const m of methods) c[m] = () => chain(value);
  // As PostgREST: .single() on no row is an error, not a null row.
  const v = value as { data?: unknown; error?: unknown };
  c.single = () => chain(v.data == null && !v.error ? { data: null, error: { message: 'no rows', code: 'PGRST116' } } : value);
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
  return c;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      dbCalls.push(`from:${table}`);
      return chain({ data: tableData.has(table) ? tableData.get(table) : null, error: null });
    },
    rpc: (fn: string) => { dbCalls.push(`rpc:${fn}`); return chain({ data: null, error: null }); },
    storage: { from: () => { dbCalls.push('storage'); return chain({ data: null, error: { message: 'no storage' } }); } },
    auth: { getUser: async () => { dbCalls.push('auth.getUser'); return { data: { user: null }, error: { message: 'no' } }; } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const SHARED_ID = '1a1a1a1a-1111-4111-8111-111111111111';
const ADMIN_ID = '2b2b2b2b-2222-4222-8222-222222222222';
const VIEWER_ID = '3c3c3c3c-3333-4333-8333-333333333333';
const INTERVIEWER_ID = '4d4d4d4d-4444-4444-8444-444444444444';
const UUID = '00000000-0000-4000-8000-000000000001';
/** A UUID with letters, so its upper-case form differs. */
const HEX_UUID = 'abcdefab-cdef-4abc-8def-abcdefabcdef';

function jwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(claims)}.c2lnbmF0dXJlLXRlc3Q`;
}
const session = (n: number) => `5e5e5e5e-${String(n).padStart(4, '0')}-4111-8111-111111111111`;

interface Login { token: string; id: string; email: string; confirmed: boolean }
const login = (id: string, email: string, claims: Record<string, unknown> = {}, confirmed = true): Login =>
  ({ token: jwt({ sub: id, session_id: session(Math.floor(Math.random() * 9000) + 1000), aal: 'aal1', ...claims }), id, email, confirmed });

const SHARED = login(SHARED_ID, 'shared.viewer@dexity.com');
const ADMIN = login(ADMIN_ID, 'admin.person@dexity.com');
const STAFF_VIEWER = login(VIEWER_ID, 'viewer.person@interviewkickstart.com');
const INTERVIEWER = login(INTERVIEWER_ID, 'interviewer.person@dexity.com');

let logins: Login[] = [SHARED, ADMIN, STAFF_VIEWER, INTERVIEWER];

const getUser: TokenVerifier = async (token) => {
  const found = logins.find((l) => l.token === token);
  if (!found) return { data: { user: null }, error: { message: 'invalid' } };
  return {
    data: { user: { id: found.id, email: found.email, email_confirmed_at: found.confirmed ? '2026-12-01T00:00:00Z' : null, app_metadata: {} } },
    error: null,
  };
};

/** The live rule, as far as these logins go: staff have allowlist entries, the shared login has none. */
const resolveAccess = async (userId: string): Promise<AccessResolution> => {
  if (userId === ADMIN_ID) return { ok: true, role: 'admin', active: true };
  if (userId === VIEWER_ID) return { ok: true, role: 'viewer', active: true };
  if (userId === INTERVIEWER_ID) return { ok: true, role: 'interviewer', active: true };
  return { ok: false, status: 403 };
};

const okShared: SharedAccessResolver = async () => ({ status: 'ok', hasRole: false });

function appFor(resolveShared: SharedAccessResolver | null = okShared) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser, resolveAccess, ...(resolveShared ? { resolveShared } : {}) },
    auditSinkOverride: async () => {},
  });
}

/** Every METHOD path the app registers, `:param` as `{param}` (the walker of contract-openapi.test.ts). */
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

const shapeOf = (template: string): string => template.replace(/\{[^}]+\}|:[A-Za-z0-9_]+/g, '{}');

async function send(app: ReturnType<typeof createApp>, method: string, path: string, token?: string): Promise<request.Response> {
  setRateLimitStore(new MemoryRateLimitStore());
  const agent = request(app) as unknown as Record<string, (p: string) => request.Test>;
  let req = agent[method.toLowerCase()]!(path);
  if (token) req = req.set('Authorization', `Bearer ${token}`);
  if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') req = req.send({});
  return req;
}

const isMiddleware401 = (res: request.Response) =>
  res.status === 401 && res.body?.error?.type === 'authentication_error' && res.body?.error?.message === 'Authentication required';
const isUniform403 = (res: request.Response) =>
  res.status === 403 && res.body?.error?.type === 'authorization_error' && res.body?.error?.message === 'Insufficient permissions';

beforeAll(() => {
  process.env.RATE_LIMIT_IP = '100000';
  process.env.RATE_LIMIT_DEFAULT = '100000';
  process.env.RATE_LIMIT_STRICT = '100000';
  process.env.WORKER_CONTEXT_SECRET = 'shared-principal-test-worker-secret-0123456789abcdef';
});

beforeEach(() => {
  dbCalls.length = 0;
  tableData.clear();
  logins = [SHARED, ADMIN, STAFF_VIEWER, INTERVIEWER];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the allowlist itself', () => {
  it('is small, GET plus exactly two bucket POSTs, and exact: a param is a lower-case canonical UUID, nothing else matches', () => {
    expect(SHARED_VIEWER_ROUTES.length).toBeLessThanOrEqual(18);
    expect(SHARED_VIEWER_ROUTES.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'POST /api/bucket-notifications/seen',
      'POST /api/buckets/:id/candidates/:candidateId/messages',
    ]);
    expect(isSharedViewerRoute('POST', `/api/buckets/${UUID}/candidates/${UUID}/messages`)).toBe(true);
    expect(isSharedViewerRoute('POST', '/api/bucket-notifications/seen')).toBe(true);
    // The method must be the entry's own: no POST on a GET-only entry, no GET on the "seen" POST.
    for (const [method, path] of [
      ['POST', '/api/buckets'], ['POST', `/api/buckets/${UUID}`], ['PATCH', `/api/buckets/${UUID}`], ['DELETE', `/api/buckets/${UUID}`],
      ['POST', `/api/buckets/${UUID}/members`], ['POST', `/api/buckets/${UUID}/move`], ['POST', `/api/buckets/${UUID}/shares`],
      ['DELETE', `/api/buckets/${UUID}/shares/${UUID}`], ['GET', `/api/buckets/for-candidate/${UUID}`],
      ['PUT', `/api/buckets/${UUID}/candidates/${UUID}/messages`], ['DELETE', `/api/buckets/${UUID}/candidates/${UUID}/messages`],
      ['PATCH', `/api/buckets/${UUID}/candidates/${UUID}/messages`], ['HEAD', `/api/buckets/${UUID}/candidates/${UUID}/messages`],
      ['GET', '/api/bucket-notifications/seen'], ['PUT', '/api/bucket-notifications/seen'], ['POST', '/api/bucket-notifications'],
      ['POST', '/api/bucket-notifications/'], ['GET', '/api/buckets/'], ['GET', `/api/buckets/${UUID}/`],
      ['GET', `/api/buckets/${HEX_UUID.toUpperCase()}`], ['POST', `/api/buckets/${UUID}/candidates/${UUID}/messages/`],
      ['POST', `/api/buckets/${UUID}/candidates/${UUID}/messages/extra`], ['GET', `/api/buckets/${UUID}/extra`],
      ['POST', '/api/bucket-notifications/seen/extra'],
    ] as const) {
      expect(isSharedViewerRoute(method, path), `${method} ${path}`).toBe(false);
    }
    expect(isSharedViewerRoute('GET', `/api/candidates/${UUID}`)).toBe(true);
    expect(isSharedViewerRoute('GET', '/api/me')).toBe(true);
    for (const [method, path] of [
      ['HEAD', `/api/candidates/${UUID}`],
      ['POST', `/api/candidates/${UUID}`],
      ['GET', `/api/candidates/${HEX_UUID.toUpperCase()}`],
      ['GET', `/api/candidates/${UUID}/`],
      ['GET', '/api/me/'],
      ['GET', '/api/candidates'],
      ['GET', '/api/candidates/summary'],
      ['GET', `/api/candidates/${UUID}/phone-cycles`],
      ['GET', `/api/candidates/${UUID}/extra/phone-attempts`],
      ['GET', '/api/screening/start'],
      ['GET', `/api/interview-rounds/${UUID}`],
      ['GET', '/api/interview-rounds/search'],
      ['GET', `//api/me`],
      ['GET', `/api/candidates/${UUID.slice(0, 35)}`],
    ] as const) {
      expect(isSharedViewerRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

describe('route-table walk with a shared principal (S7 bullet 1)', () => {
  it('everything outside SHARED_VIEWER_ROUTES is refused with no database read; every entry is a real GET route', async () => {
    const resolveShared = vi.fn(okShared);
    const app = appFor(resolveShared);
    const routes = collectExpressRoutes(app);
    const allowedShapes = new Set(SHARED_VIEWER_ROUTES.map((r) => `${r.method} ${shapeOf(r.path)}`));
    // The Candidates page job filter's read is a staff route the walk below must refuse.
    expect(routes).toContain('GET /api/candidates/ashby-jobs');

    // Every allowlist entry is a real mounted route (a stale entry fails here).
    const mountedShapes = new Set(routes.map((route) => { const [m, p] = route.split(' '); return `${m} ${shapeOf(p!)}`; }));
    for (const shape of allowedShapes) expect(mountedShapes.has(shape), `stale allowlist entry ${shape}`).toBe(true);

    const failures: string[] = [];
    let staffGated = 0;
    let ownBoundary = 0;
    let allowed = 0;
    for (const route of routes) {
      const [method, template] = route.split(' ') as [string, string];
      if (allowedShapes.has(`${method} ${shapeOf(template)}`)) { allowed += 1; continue; }
      const path = template.replace(/\{[^}]+\}/g, UUID);

      const anonymous = await send(app, method, path);
      dbCalls.length = 0;
      const shared = await send(app, method, path, SHARED.token);

      if (isMiddleware401(anonymous)) {
        staffGated += 1;
        if (!isUniform403(shared)) failures.push(`${route}: shared principal got ${shared.status} ${JSON.stringify(shared.body)}`);
        if (dbCalls.length > 0) failures.push(`${route}: shared principal's request read ${dbCalls.join(', ')}`);
      } else {
        // A pre-auth boundary (worker secret, webhook signature, public candidate route): the shared
        // token adds nothing (a worker door may say 403 for a wrong bearer where it says 401 for none).
        ownBoundary += 1;
        const bothRefused = [401, 403].includes(anonymous.status) && [401, 403].includes(shared.status);
        if (shared.status !== anonymous.status && !bothRefused) {
          failures.push(`${route}: own boundary, anonymous ${anonymous.status} but shared principal ${shared.status}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(routes.length).toBeGreaterThan(200);
    expect(staffGated).toBeGreaterThan(120);
    expect(ownBoundary).toBeGreaterThan(0);
    expect(allowed).toBe(SHARED_VIEWER_ROUTES.length);
    // The principal really was resolved as shared (the walk is not vacuous).
    expect(resolveShared).toHaveBeenCalled();
  }, 180_000);

  it('every non-GET (and HEAD) on every allowlisted path, and near-miss paths, are the uniform 403 with no read', async () => {
    const app = appFor();
    for (const route of SHARED_VIEWER_ROUTES) {
      const path = route.path.replace(/:[A-Za-z0-9_]+/g, UUID);
      // A (method, path) pair that is itself an entry is allowed; every other method on the path is not.
      const own = new Set(SHARED_VIEWER_ROUTES.filter((r) => r.path === route.path).map((r) => r.method as string));
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        if (own.has(method)) continue;
        dbCalls.length = 0;
        const res = await send(app, method, path, SHARED.token);
        expect(res.status, `${method} ${path}`).toBe(403);
        if (method !== 'HEAD') expect(isUniform403(res), `${method} ${path}`).toBe(true);
        expect(dbCalls, `${method} ${path}`).toEqual([]);
      }
      dbCalls.length = 0;
      const slash = await send(app, 'GET', `${path}/`, SHARED.token);
      expect(isUniform403(slash), `${path}/`).toBe(true);
      expect(dbCalls).toEqual([]);
    }
    for (const path of [`/api/candidates/${HEX_UUID.toUpperCase()}`, '/api/candidates', '/api/roles', '/api/impact/summary', '/nowhere', '/api/interview-rounds/availability']) {
      dbCalls.length = 0;
      const res = await send(app, 'GET', path, SHARED.token);
      expect(isUniform403(res), path).toBe(true);
      expect(dbCalls, path).toEqual([]);
    }
  });

  it('/api/shared is no route: any method or path under it meets the staff sign-in check like any unknown path', async () => {
    const app = appFor();
    expect(collectExpressRoutes(app).filter((route) => route.split(' ')[1]!.startsWith('/api/shared'))).toEqual([]);
    for (const path of ['/api/shared', '/api/shared/me', `/api/shared/candidates/${UUID}`, `/api/shared/interview-rounds/${UUID}`]) {
      for (const method of ['GET', 'POST']) {
        expect(isMiddleware401(await send(app, method, path)), `anonymous ${method} ${path}`).toBe(true);
        dbCalls.length = 0;
        expect(isUniform403(await send(app, method, path, SHARED.token)), `shared ${method} ${path}`).toBe(true);
        expect(dbCalls, `shared ${method} ${path}`).toEqual([]);
      }
    }
  });

  it('CONTROL: an unknown path for a staff login is not refused by the gate (the gate is shared-only)', async () => {
    const app = appFor();
    const res = await send(app, 'GET', '/api/roles', ADMIN.token);
    expect(res.status).not.toBe(403);
  });
});

describe('allowlisted routes answer the shared principal as they answer an admin (S7 bullet 2)', () => {
  it('same status as an admin on every entry (null database double)', async () => {
    const app = appFor();
    for (const route of SHARED_VIEWER_ROUTES.filter((r) => r.method === 'GET')) {
      const path = route.path.replace(/:[A-Za-z0-9_]+/g, UUID)
        + (route.path.endsWith('/recording') ? `?session_id=${UUID}` : '');
      const admin = await send(app, 'GET', path, ADMIN.token);
      const shared = await send(app, 'GET', path, SHARED.token);
      expect(isUniform403(shared), `${path}: ${JSON.stringify(shared.body)}`).toBe(false);
      expect(shared.status, `${path}: admin ${admin.status} ${JSON.stringify(admin.body)} / shared ${JSON.stringify(shared.body)}`).toBe(admin.status);
    }
  });

  it('the candidate read keeps the phone number redacted for the shared principal (viewer rule)', async () => {
    tableData.set('candidates', { id: UUID, name: 'Test Person', email: 'person@example.test', phone_raw: '+91 90000 00000', phone_e164: '+919000000000', parsed: {} });
    const app = appFor();
    const admin = await send(app, 'GET', `/api/candidates/${UUID}`, ADMIN.token);
    const shared = await send(app, 'GET', `/api/candidates/${UUID}`, SHARED.token);
    expect(admin.status).toBe(200);
    expect(shared.status).toBe(200);
    expect(JSON.stringify(admin.body)).toContain('+919000000000');
    expect(JSON.stringify(shared.body)).not.toContain('+919000000000');
    expect(JSON.stringify(shared.body)).not.toContain('90000 00000');
    expect(Object.keys(shared.body).sort()).toEqual(Object.keys(admin.body).sort());
  });
});

describe('the transcript exception (S3)', () => {
  function seedSession() {
    tableData.set('call_sessions', { id: UUID, candidate_id: UUID, status: 'completed' });
    tableData.set('transcript_turns', [{ speaker: 'candidate', text: 'hello there', is_gate: false, turn_index: 0 }]);
    tableData.set('assessments', null);
  }

  it('the shared principal, an admin and an interviewer (M056) read it; a staff viewer is refused exactly as today', async () => {
    seedSession();
    const app = appFor();
    const admin = await send(app, 'GET', `/api/screening/${UUID}`, ADMIN.token);
    const shared = await send(app, 'GET', `/api/screening/${UUID}`, SHARED.token);
    expect(admin.status).toBe(200);
    expect(shared.status).toBe(200);
    expect(shared.body.transcript).toEqual(admin.body.transcript);
    expect(shared.body.transcript[0].text).toBe('hello there');

    const interviewer = await send(app, 'GET', `/api/screening/${UUID}`, INTERVIEWER.token);
    expect(interviewer.status).toBe(200);
    expect(interviewer.body).toEqual(admin.body);

    for (const staff of [STAFF_VIEWER]) {
      dbCalls.length = 0;
      const res = await send(app, 'GET', `/api/screening/${UUID}`, staff.token);
      expect(isUniform403(res), staff.email).toBe(true);
      expect(dbCalls.filter((c) => c !== 'from:audit_events'), staff.email).toEqual([]);
    }
  });

  it('every other screening route stays admin-only, and closed to the shared principal', async () => {
    const app = appFor();
    for (const login of [SHARED, STAFF_VIEWER, INTERVIEWER]) {
      const start = await send(app, 'POST', '/api/screening/start', login.token);
      expect(start.status, login.email).toBe(403);
      const turn = await send(app, 'POST', `/api/screening/${UUID}/turn`, login.token);
      expect(turn.status, login.email).toBe(403);
    }
  });
});

describe('who is a shared principal (S7 bullet 3)', () => {
  it('ok with has_role false: /api/me is the shared shape', async () => {
    const app = appFor();
    const res = await send(app, 'GET', '/api/me', SHARED.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: SHARED_ID,
      email: 'shared.viewer@dexity.com',
      role: 'viewer',
      active: true,
      legacyBrowserScreeningEnabled: expect.any(Boolean),
      principal: 'shared_viewer',
    });
  });

  it('staff /api/me answers gain principal staff and never consult the shared resolver', async () => {
    const resolveShared = vi.fn(okShared);
    const app = appFor(resolveShared);
    for (const [staff, role] of [[ADMIN, 'admin'], [STAFF_VIEWER, 'viewer'], [INTERVIEWER, 'interviewer']] as const) {
      const res = await send(app, 'GET', '/api/me', staff.token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ userId: staff.id, role, active: true, principal: 'staff' });
    }
    expect(resolveShared).not.toHaveBeenCalled();
  });

  it('has_role true, denied, disabled, a throw, or a malformed answer: the uniform 403', async () => {
    const answers: SharedAccessResolver[] = [
      async () => ({ status: 'ok', hasRole: true }),
      async () => ({ status: 'denied' }),
      async () => ({ status: 'disabled' }),
      async () => { throw new Error('rpc down'); },
      async () => ({ status: 'ok' } as never),
      async () => null as never,
    ];
    for (const answer of answers) {
      const app = appFor(answer);
      const me = await send(app, 'GET', '/api/me', SHARED.token);
      expect(isUniform403(me)).toBe(true);
      const candidate = await send(app, 'GET', `/api/candidates/${UUID}`, SHARED.token);
      expect(isUniform403(candidate)).toBe(true);
    }
  });

  it('the off switch (disabled) takes effect on the very next request', async () => {
    let enabled = true;
    const app = appFor(async () => (enabled ? { status: 'ok', hasRole: false } : { status: 'disabled' }));
    expect((await send(app, 'GET', '/api/me', SHARED.token)).status).toBe(200);
    enabled = false;
    expect(isUniform403(await send(app, 'GET', '/api/me', SHARED.token))).toBe(true);
  });

  it('unverified email, outside domain, missing/odd session id, sub mismatch: 403 without calling the resolver', async () => {
    const cases: Login[] = [
      login('6f6f6f6f-6666-4666-8666-666666666661', 'unverified@dexity.com', {}, false),
      login('6f6f6f6f-6666-4666-8666-666666666662', 'someone@gmail.com'),
      login('6f6f6f6f-6666-4666-8666-666666666663', 'someone@dexity.com.evil.test'),
      { ...login('6f6f6f6f-6666-4666-8666-666666666664', 'nosession@dexity.com'), token: jwt({ sub: '6f6f6f6f-6666-4666-8666-666666666664', aal: 'aal1' }) },
      login('6f6f6f6f-6666-4666-8666-666666666665', 'upper@dexity.com', { session_id: '5E5E5E5E-1111-4111-8111-111111111111' }),
      login('6f6f6f6f-6666-4666-8666-666666666666', 'odd@dexity.com', { session_id: 'not-a-uuid' }),
      login('6f6f6f6f-6666-4666-8666-666666666667', 'mismatch@dexity.com', { sub: '6f6f6f6f-6666-4666-8666-000000000000' }),
      login('NOT-CANONICAL-ID', 'weird@dexity.com', { sub: 'NOT-CANONICAL-ID' }),
    ];
    logins = [...logins, ...cases];
    const resolveShared = vi.fn(okShared);
    const app = appFor(resolveShared);
    for (const c of cases) {
      const res = await send(app, 'GET', '/api/me', c.token);
      expect(isUniform403(res), c.email).toBe(true);
    }
    expect(resolveShared).not.toHaveBeenCalled();
  });

  it('with injected staff deps and no shared resolver there is no shared principal (and no live RPC)', async () => {
    const app = appFor(null);
    dbCalls.length = 0;
    const res = await send(app, 'GET', '/api/me', SHARED.token);
    expect(isUniform403(res)).toBe(true);
    expect(dbCalls).toEqual([]);
  });

  it('the legacy getUser-only seam never yields a shared principal', async () => {
    const legacyGetUser: TokenVerifier = async () => ({
      data: { user: { id: SHARED_ID, email: 'shared.viewer@dexity.com', email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: { app_role: 'viewer' } } },
      error: null,
    });
    const app = createApp({
      nodeEnv: 'test',
      webOrigin: 'http://localhost:5173',
      authDeps: { getUser: legacyGetUser, resolveShared: okShared },
      auditSinkOverride: async () => {},
    });
    const res = await send(app, 'GET', '/api/me', SHARED.token);
    expect(res.status).toBe(200);
    expect(res.body.principal).toBe('staff');
    // Not shared, so not limited by the shared gate either: the staff rules apply as before.
    const roles = await send(app, 'GET', '/api/roles', SHARED.token);
    expect(isUniform403(roles)).toBe(false);

    const direct = await resolveFullAuth(SHARED.token, { getUser: legacyGetUser }, { sharedCheck: async () => true });
    expect(direct.ok && direct.user.shared).toBeFalsy();
  });

  it('other callers of resolveFullAuth (no sharedCheck, e.g. the LiveKit in-route auth) never yield one', async () => {
    const denied = await resolveFullAuth(SHARED.token, { getUser, resolveAccess });
    expect(denied).toEqual({ ok: false, status: 403, message: 'Insufficient permissions' });
    const staff = await resolveFullAuth(ADMIN.token, { getUser, resolveAccess }, { sharedCheck: async () => true });
    expect(staff.ok && staff.user.shared).toBeFalsy();
    expect(staff.ok && staff.user.appRole).toBe('admin');
    const shared = await resolveFullAuth(SHARED.token, { getUser, resolveAccess }, { sharedCheck: async () => true });
    expect(shared.ok && shared.user).toMatchObject({ id: SHARED_ID, appRole: 'viewer', active: true, shared: true, orgId: null });
    const throwing = await resolveFullAuth(SHARED.token, { getUser, resolveAccess }, { sharedCheck: async () => { throw new Error('x'); } });
    expect(throwing.ok).toBe(false);
  });

  it('a shared principal writes nothing on its way in (no membership row, no allowlist entry)', async () => {
    const app = appFor();
    dbCalls.length = 0;
    const res = await send(app, 'GET', '/api/me', SHARED.token);
    expect(res.status).toBe(200);
    expect(dbCalls).toEqual([]);
  });
});

describe('the default resolver (the 0157 RPC production asks)', () => {
  function rpcClient(answer: () => unknown) {
    const calls: Array<{ fn: string; args: unknown }> = [];
    const db: SharedRpcClient = {
      rpc: (fn, args) => {
        calls.push({ fn, args });
        return Promise.resolve().then(answer) as PromiseLike<{ data: unknown; error: unknown }>;
      },
    };
    return { db, calls };
  }

  it('asks resolve_shared_viewer_access with exactly the user id and the session id', async () => {
    const { db, calls } = rpcClient(() => ({ data: { status: 'ok', has_role: false }, error: null }));
    await createDefaultSharedAccessResolver(db)(SHARED_ID, session(1));
    expect(calls).toEqual([{ fn: 'resolve_shared_viewer_access', args: { p_user_id: SHARED_ID, p_session_id: session(1) } }]);
  });

  it('maps ok (with a boolean has_role) and disabled to their decisions', async () => {
    const decide = (data: unknown) => createDefaultSharedAccessResolver(rpcClient(() => ({ data, error: null })).db)(SHARED_ID, session(1));
    expect(await decide({ status: 'ok', has_role: false })).toEqual({ status: 'ok', hasRole: false });
    expect(await decide({ status: 'ok', has_role: true })).toEqual({ status: 'ok', hasRole: true });
    expect(await decide({ status: 'disabled' })).toEqual({ status: 'disabled' });
  });

  it('an RPC error, a throw and every malformed or unknown answer are denied', async () => {
    const answers: Array<[string, () => unknown]> = [
      ['rpc error', () => ({ data: null, error: { message: 'boom' } })],
      ['thrown', () => { throw new Error('boom'); }],
      ['null data', () => ({ data: null, error: null })],
      ['not an object', () => ({ data: 'ok', error: null })],
      ['upper-case OK', () => ({ data: { status: 'OK' }, error: null })],
      // ok without a boolean has_role is malformed: never guess whether the login is staff.
      ['ok without has_role', () => ({ data: { status: 'ok' }, error: null })],
      ['has_role as text', () => ({ data: { status: 'ok', has_role: 'false' }, error: null })],
      ['denied', () => ({ data: { status: 'denied' }, error: null })],
      ['unknown status', () => ({ data: { status: 'maybe' }, error: null })],
    ];
    for (const [label, answer] of answers) {
      const decision = await createDefaultSharedAccessResolver(rpcClient(answer).db)(SHARED_ID, session(1));
      expect(decision, label).toEqual({ status: 'denied' });
    }
  });

  it('a synchronous throw from the client is denied too', async () => {
    const db: SharedRpcClient = { rpc: () => { throw new Error('boom'); } };
    expect(await createDefaultSharedAccessResolver(db)(SHARED_ID, session(1))).toEqual({ status: 'denied' });
  });
});
