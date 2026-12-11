/**
 * M045 S7 (2B): the sign-in check through the REAL app (createApp), in both modes.
 *
 *   1. Defaults (AUTH_VERIFY_MODE unset, AUTH_CACHE_TTL_MS unset): the same calls in the same order
 *      as today, injected and live; nothing of the local path runs.
 *   2. Local mode: fast path, today's path on `slow`, refusals, key-set outage, revocation timing with
 *      a controlled clock, the admin routes' clear, the shared viewer, aal, users never crossing.
 *   3. Nothing this slice adds (logs, headers, error bodies) carries a token, its hash, an email or a
 *      user id.
 *
 * Keys are generated per run; users and emails are synthetic.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from 'jose';
import { createApp } from '../app.js';
import {
  authErrorBody,
  createDefaultStaffAccessCheck,
  createFallbackLog,
  STAFF_CHECK_TIMEOUT_MS,
  resolveFullAuth,
  setAuthSupabaseClient,
  type AccessResolution,
  type LocalAuthPath,
  type StaffAccessDecision,
  type TokenVerifier,
} from '../lib/auth.js';
import { StaffAuthCache } from '../lib/auth-cache.js';
import { createJwksKeySet, createLocalTokenVerifier } from '../lib/jwt-verify.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import type { SharedAccessResolver } from '../lib/shared-viewer.js';

// ── The live client, mocked: records every call in order ─────────────

const calls: string[] = [];
let rpcAnswer: (fn: string, args: Record<string, unknown>) => { data: unknown; error: unknown } = () => ({ data: null, error: { message: 'unknown rpc' } });
let liveGetUser: (token: string) => { data: { user: Record<string, unknown> | null }; error: { message: string } | null } = () => ({ data: { user: null }, error: { message: 'no' } });

vi.mock('../lib/supabase.js', () => {
  const chain = (value: unknown): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'range', 'single', 'maybeSingle', 'insert', 'update']) c[m] = () => chain(value);
    c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
    return c;
  };
  return {
    supabase: {
      from: (table: string) => { calls.push(`from:${table}`); return chain({ data: null, error: null }); },
      rpc: async (fn: string, args: Record<string, unknown>) => { calls.push(`rpc:${fn}`); return rpcAnswer(fn, args); },
      auth: { getUser: async (token: string) => { calls.push('auth.getUser'); return liveGetUser(token); } },
      storage: { from: () => chain({ data: null, error: { message: 'no storage' } }) },
    },
    RESUME_BUCKET: 'resumes_v2',
  };
});

// ── Synthetic people ─────────────────────────────────────────────────

const ADMIN_ID = '0a0a0a0a-1111-4111-8111-111111111111';
const VIEWER_ID = '0b0b0b0b-1111-4111-8111-111111111111';
const SHARED_ID = '0c0c0c0c-1111-4111-8111-111111111111';
const OTHER_ADMIN_ID = '0d0d0d0d-1111-4111-8111-111111111111';
const SESSION = (n: number) => `5e5e5e5e-2222-4222-8222-${String(n).padStart(12, '0')}`;
const EMAIL: Record<string, string> = {
  [ADMIN_ID]: 'admin.person@dexity.com',
  [VIEWER_ID]: 'viewer.person@interviewkickstart.com',
  [SHARED_ID]: 'shared.person@dexity.com',
  [OTHER_ADMIN_ID]: 'other.admin@dexity.com',
};
const ENTRY_ID = '9e9e9e9e-3333-4333-8333-333333333333';
const ENTRY_ID_2 = '9f9f9f9f-3333-4333-8333-333333333333';

const BASE = 'https://test-project.supabase.co'; // vitest.setup.ts SUPABASE_URL
const ISSUER = `${BASE}/auth/v1`;
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
let nowMs = T0;
const now = () => nowMs;
const sec = () => Math.floor(nowMs / 1000);

let KEY: { privateKey: KeyLike; jwk: JWK };
let OTHER_KEY: { privateKey: KeyLike; jwk: JWK };

async function makeKey(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' } };
}

async function tokenFor(userId: string, opts: { session?: number; claims?: Record<string, unknown>; key?: { privateKey: KeyLike; jwk: JWK }; alg?: string } = {}): Promise<string> {
  const key = opts.key ?? KEY;
  return new SignJWT({
    iss: ISSUER,
    aud: 'authenticated',
    role: 'authenticated',
    sub: userId,
    session_id: SESSION(opts.session ?? 1),
    email: EMAIL[userId],
    aal: 'aal1',
    iat: sec(),
    exp: sec() + 3600,
    ...opts.claims,
  }).setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid: key.jwk.kid }).sign(key.privateKey);
}

beforeAll(async () => {
  KEY = await makeKey('kid-live');
  OTHER_KEY = await makeKey('kid-live');
});

// ── Today's path, injected: getUser, the allowlist, the shared viewer ──

/** Tokens Supabase Auth still accepts (sign-out removes one). */
const authAccepts = new Set<string>();
/** The allowlist's answer per user. */
const access = new Map<string, AccessResolution>();
/** The read-only check's answer per user (and session liveness). */
const staff = new Map<string, StaffAccessDecision>();

const getUser: TokenVerifier = async (token) => {
  calls.push('getUser');
  if (!authAccepts.has(token)) return { data: { user: null }, error: { message: 'invalid' } };
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string };
  return {
    data: { user: { id: payload.sub, email: EMAIL[payload.sub], email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } },
    error: null,
  };
};
const resolveAccess = async (userId: string): Promise<AccessResolution> => {
  calls.push('resolveAccess');
  return access.get(userId) ?? { ok: false, status: 403 };
};
const resolveShared: SharedAccessResolver = async (userId) => {
  calls.push('resolveShared');
  return userId === SHARED_ID ? { status: 'ok', hasRole: false } : { status: 'denied' };
};
const staffCheck = async (userId: string, sessionId: string, email: string): Promise<StaffAccessDecision> => {
  calls.push('staffCheck');
  expect(email).toBe(EMAIL[userId]);
  expect(sessionId).toMatch(/^5e5e5e5e-/);
  return staff.get(userId) ?? { status: 'slow' };
};

const jwks = { keys: [] as JWK[], down: false, fetches: 0 };
const fakeFetch = (async () => {
  jwks.fetches += 1;
  if (jwks.down) throw new TypeError('fetch failed');
  return new Response(JSON.stringify({ keys: jwks.keys }), { status: 200 });
}) as typeof fetch;

function localPath(ttlMs = 60_000): LocalAuthPath & { cache: StaffAuthCache } {
  const keySet = createJwksKeySet({ url: new URL(`${ISSUER}/.well-known/jwks.json`), fetchImpl: fakeFetch, now });
  const verify = createLocalTokenVerifier({ issuer: ISSUER, getKey: keySet.getKey, now });
  // A quiet, per-test fallback counter (the leak test below uses one that writes).
  return { verify, staffCheck, cache: new StaffAuthCache({ ttlMs, now }), fallbackLog: createFallbackLog({ now, write: () => {} }) };
}

function appWith(local?: LocalAuthPath) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser, resolveAccess, resolveShared },
    ...(local ? { authLocal: local } : {}),
    auditSinkOverride: async () => {},
  });
}

const me = (app: ReturnType<typeof createApp>, token: string) => request(app).get('/api/me').set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(100_000));
  nowMs = T0;
  calls.length = 0;
  authAccepts.clear();
  access.clear();
  staff.clear();
  jwks.keys = [KEY.jwk];
  jwks.down = false;
  jwks.fetches = 0;
  rpcAnswer = () => ({ data: null, error: { message: 'unknown rpc' } });
  liveGetUser = () => ({ data: { user: null }, error: { message: 'no' } });
  access.set(ADMIN_ID, { ok: true, role: 'admin', active: true });
  access.set(VIEWER_ID, { ok: true, role: 'viewer', active: true });
  access.set(OTHER_ADMIN_ID, { ok: true, role: 'admin', active: true });
  staff.set(ADMIN_ID, { status: 'ok', role: 'admin', orgId: null });
  staff.set(VIEWER_ID, { status: 'ok', role: 'viewer', orgId: null });
  staff.set(OTHER_ADMIN_ID, { status: 'ok', role: 'admin', orgId: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.AUTH_VERIFY_MODE;
  delete process.env.AUTH_CACHE_TTL_MS;
  delete process.env.SERVER_TIMING;
});

// ═════════════════════════════════════════════════════════════════════
// 1. Defaults: today's calls, in today's order
// ═════════════════════════════════════════════════════════════════════

describe('defaults: the request path is unchanged', () => {
  it('injected deps, no local path: getUser, then the allowlist, then (on deny) the shared viewer, and nothing else', async () => {
    const app = appWith();
    const admin = await tokenFor(ADMIN_ID);
    const shared = await tokenFor(SHARED_ID);
    const unknown = await tokenFor(VIEWER_ID);
    authAccepts.add(admin);
    authAccepts.add(shared);

    expect((await me(app, admin)).status).toBe(200);
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    calls.length = 0;
    expect((await me(app, admin)).status).toBe(200); // no cache by default
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    calls.length = 0;
    const sharedRes = await me(app, shared);
    expect(sharedRes.status).toBe(200);
    expect(sharedRes.body.principal).toBe('shared_viewer');
    expect(calls).toEqual(['getUser', 'resolveAccess', 'resolveShared']);
    calls.length = 0;
    expect((await me(app, unknown)).status).toBe(401);
    expect(calls).toEqual(['getUser']);
    expect(jwks.fetches).toBe(0);
  });

  it('live (no deps), AUTH_VERIFY_MODE unset or remote: Supabase Auth getUser, resolve_allowlist_access, then resolve_shared_viewer_access on deny', async () => {
    for (const mode of [undefined, 'remote', 'REMOTE', 'bogus']) {
      if (mode === undefined) delete process.env.AUTH_VERIFY_MODE; else process.env.AUTH_VERIFY_MODE = mode;
      process.env.AUTH_CACHE_TTL_MS = '60000'; // ignored in remote mode
      const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} });
      const token = await tokenFor(ADMIN_ID);
      liveGetUser = () => ({ data: { user: { id: ADMIN_ID, email: EMAIL[ADMIN_ID], email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null });
      rpcAnswer = (fn) => fn === 'resolve_allowlist_access' ? { data: { status: 'ok', role: 'admin', active: true }, error: null } : { data: null, error: { message: 'x' } };
      calls.length = 0;
      expect((await me(app, token)).status).toBe(200);
      expect((await me(app, token)).status).toBe(200);
      expect(calls).toEqual(['auth.getUser', 'rpc:resolve_allowlist_access', 'auth.getUser', 'rpc:resolve_allowlist_access']);

      rpcAnswer = (fn) => fn === 'resolve_allowlist_access' ? { data: { status: 'denied' }, error: null } : { data: { status: 'denied' }, error: null };
      calls.length = 0;
      expect((await me(app, token)).status).toBe(403);
      expect(calls).toEqual(['auth.getUser', 'rpc:resolve_allowlist_access', 'rpc:resolve_shared_viewer_access']);
    }
  });

  it('live, AUTH_VERIFY_MODE=local but the key set unreachable: exactly today\'s calls, and today\'s answer', async () => {
    process.env.AUTH_VERIFY_MODE = 'local';
    let keyFetches = 0;
    vi.stubGlobal('fetch', async () => { keyFetches += 1; throw new TypeError('fetch failed'); });
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} });
    const token = await tokenFor(ADMIN_ID);
    liveGetUser = () => ({ data: { user: { id: ADMIN_ID, email: EMAIL[ADMIN_ID], email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata: {} } }, error: null });
    rpcAnswer = (fn) => fn === 'resolve_allowlist_access' ? { data: { status: 'ok', role: 'admin', active: true }, error: null } : { data: null, error: { message: 'x' } };
    const res = await me(app, token);
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('admin');
    expect(calls).toEqual(['auth.getUser', 'rpc:resolve_allowlist_access']);
    expect(keyFetches).toBe(1);
    // A token Supabase Auth refuses stays refused.
    liveGetUser = () => ({ data: { user: null }, error: { message: 'invalid' } });
    expect((await me(app, token)).status).toBe(401);
  });

  it('live, AUTH_VERIFY_MODE=local with the key set up: one staff_access_check, then (AUTH_CACHE_TTL_MS=60000) nothing', async () => {
    process.env.AUTH_VERIFY_MODE = 'local';
    process.env.AUTH_CACHE_TTL_MS = '60000';
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), { status: 200 });
    });
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} });
    // Real tokens carry the wall clock: sign one for now.
    nowMs = Date.now();
    const token = await tokenFor(ADMIN_ID);
    let checkArgs: Record<string, unknown> | null = null;
    rpcAnswer = (fn, args) => {
      if (fn === 'staff_access_check') { checkArgs = args; return { data: { status: 'ok', role: 'admin', active: true, org_id: null }, error: null }; }
      return { data: null, error: { message: 'x' } };
    };
    const first = await me(app, token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ userId: ADMIN_ID, email: EMAIL[ADMIN_ID], role: 'admin', principal: 'staff' });
    expect(calls).toEqual(['rpc:staff_access_check']);
    expect(checkArgs).toEqual({ p_user_id: ADMIN_ID, p_session_id: SESSION(1), p_email: EMAIL[ADMIN_ID] });
    expect(seen).toEqual([`${ISSUER}/.well-known/jwks.json`]);
    calls.length = 0;
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════
// 2. Local mode
// ═════════════════════════════════════════════════════════════════════

describe('local mode: the fast path', () => {
  it('answers from the read-only check, then from the cache; never getUser or the locking resolver', async () => {
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    const first = await me(app, token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ userId: ADMIN_ID, email: EMAIL[ADMIN_ID], role: 'admin', active: true, principal: 'staff' });
    expect(calls).toEqual(['staffCheck']);
    calls.length = 0;
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual([]);
    expect(local.cache.size).toBe(1);
  });

  it('gives exactly the AuthUser today\'s path gives (same fields, same order, same values)', async () => {
    const token = await tokenFor(ADMIN_ID, { claims: { aal: 'aal2' } });
    authAccepts.add(token);
    const remote = await resolveFullAuth(token, { getUser, resolveAccess });
    const local = await resolveFullAuth(token, { getUser, resolveAccess }, { local: localPath() });
    expect(remote.ok && local.ok).toBe(true);
    expect(JSON.stringify(local)).toBe(JSON.stringify(remote));
    expect(local.ok && local.user.aal).toBe('aal2');
  });

  it('the cache off (TTL 0): the read-only check runs on every request', async () => {
    const app = appWith(localPath(0));
    const token = await tokenFor(ADMIN_ID);
    await me(app, token);
    await me(app, token);
    expect(calls).toEqual(['staffCheck', 'staffCheck']);
  });

  it('one user\'s entry never answers another user\'s or another token', async () => {
    const local = localPath();
    const app = appWith(local);
    const adminToken = await tokenFor(ADMIN_ID);
    const viewerToken = await tokenFor(VIEWER_ID, { session: 2 });
    expect((await me(app, adminToken)).body.role).toBe('admin');
    const viewer = await me(app, viewerToken);
    expect(viewer.body).toMatchObject({ userId: VIEWER_ID, role: 'viewer' });
    // A second token of the same user and session is its own entry.
    nowMs += 1_000;
    const adminToken2 = await tokenFor(ADMIN_ID);
    calls.length = 0;
    expect((await me(app, adminToken2)).body.role).toBe('admin');
    expect(calls).toEqual(['staffCheck']);
  });

  it('aal is carried as today and is not an authorization input', async () => {
    const app = appWith(localPath());
    expect((await me(app, await tokenFor(ADMIN_ID, { claims: { aal: 'aal1' } }))).status).toBe(200);
    const token = await tokenFor(ADMIN_ID, { session: 3, claims: { aal: 'aal2' } });
    const res = await resolveFullAuth(token, {}, { local: localPath() });
    expect(res.ok && res.user.aal).toBe('aal2');
  });
});

describe('local mode: anything else runs today\'s exact path', () => {
  it('slow: getUser and the allowlist decide, and nothing is cached', async () => {
    staff.set(ADMIN_ID, { status: 'slow' });
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    authAccepts.add(token);
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual(['staffCheck', 'getUser', 'resolveAccess']);
    calls.length = 0;
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual(['staffCheck', 'getUser', 'resolveAccess']);
    expect(local.cache.size).toBe(0);
  });

  it('a token without an email: today\'s path decides (getUser supplies the email), nothing cached', async () => {
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID, { claims: { email: undefined } });
    authAccepts.add(token);
    expect((await me(app, token)).status).toBe(200); // today's getUser supplies the email
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    expect(local.cache.size).toBe(0);
  });

  it('a check that throws or answers garbage: today\'s path', async () => {
    const token = await tokenFor(ADMIN_ID);
    authAccepts.add(token);
    for (const broken of [
      async () => { throw new Error('rpc down'); },
      async () => ({ status: 'ok', role: 'superuser', orgId: null }) as unknown as StaffAccessDecision,
      async () => null as unknown as StaffAccessDecision,
    ]) {
      calls.length = 0;
      const local = { ...localPath(), staffCheck: broken };
      const res = await resolveFullAuth(token, { getUser, resolveAccess }, { local });
      expect(res.ok).toBe(true);
      expect(calls).toEqual(['getUser', 'resolveAccess']);
      expect(local.cache.size).toBe(0);
    }
  });

  it('the shared viewer behaves as today and is never cached', async () => {
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(SHARED_ID);
    authAccepts.add(token);
    for (let i = 0; i < 2; i += 1) {
      calls.length = 0;
      const res = await me(app, token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ principal: 'shared_viewer', role: 'viewer' });
      expect(calls).toEqual(['staffCheck', 'getUser', 'resolveAccess', 'resolveShared']);
    }
    expect(local.cache.size).toBe(0);
    // And a shared viewer still gets only its exact reads.
    expect((await request(app).get('/api/roles').set('Authorization', `Bearer ${token}`)).status).toBe(403);
  });

  it('remote mode answers the shared viewer the same', async () => {
    const app = appWith();
    const token = await tokenFor(SHARED_ID);
    authAccepts.add(token);
    const res = await me(app, token);
    expect(res.body).toMatchObject({ principal: 'shared_viewer', role: 'viewer' });
  });
});

describe('local mode: refusals are today\'s 401, with no fallback and nothing cached', () => {
  // Built from parts at run time: no key-shaped literal in this file.
  const secret = new TextEncoder().encode(['an', 'hs256', 'test', 'only', 'value', 'of', 'at', 'least', '32', 'bytes'].join('-'));
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const cases: Array<[string, () => Promise<string>]> = [
    ['another key', () => tokenFor(ADMIN_ID, { key: OTHER_KEY })],
    ['another key, with another issuer too', () => tokenFor(ADMIN_ID, { key: OTHER_KEY, claims: { iss: 'https://other-project.supabase.co/auth/v1' } })],
    ['alg none', async () => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: ISSUER, aud: 'authenticated', role: 'authenticated', sub: ADMIN_ID, session_id: SESSION(1), iat: sec(), exp: sec() + 3600 })}.`],
    ['HS256 signed with a secret', () => new SignJWT({ iss: ISSUER, aud: 'authenticated', role: 'authenticated', sub: ADMIN_ID, session_id: SESSION(1), email: EMAIL[ADMIN_ID], iat: sec(), exp: sec() + 3600 }).setProtectedHeader({ alg: 'HS256' }).sign(secret)],
    ['a service-role-shaped HS256 token', () => new SignJWT({ iss: 'supabase', role: 'service_role', iat: sec(), exp: sec() + 3600 }).setProtectedHeader({ alg: 'HS256' }).sign(secret)],
    ['an anon-shaped HS256 token', () => new SignJWT({ iss: 'supabase', role: 'anon', iat: sec(), exp: sec() + 3600 }).setProtectedHeader({ alg: 'HS256' }).sign(secret)],
    ['malformed sub', () => tokenFor(ADMIN_ID, { claims: { sub: 'admin' } })],
    ['expired', () => tokenFor(ADMIN_ID, { claims: { exp: sec() - 60, iat: sec() - 3660 } })],
    ['not yet valid', () => tokenFor(ADMIN_ID, { claims: { nbf: sec() + 120 } })],
  ];
  for (const [label, make] of cases) {
    it(label, async () => {
      const local = localPath();
      const app = appWith(local);
      const token = await make();
      authAccepts.add(token); // even if Supabase Auth would take it, the local refusal stands
      const res = await me(app, token);
      expect(res.status).toBe(401);
      expect(res.body).toEqual(authErrorBody(401));
      expect(calls).toEqual([]);
      expect(local.cache.size).toBe(0);
    });
  }
});

describe('local mode: correctly signed tokens the local check does not expect go to today\'s path', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['another issuer', { iss: 'https://other-project.supabase.co/auth/v1' }, 'issuer'],
    ['the issuer with a trailing slash', { iss: `${ISSUER}/` }, 'issuer'],
    ['another audience', { aud: 'other' }, 'audience'],
    ['another role', { role: 'service_role' }, 'role'],
    ['no session_id', { session_id: undefined }, 'session'],
  ];
  for (const [label, claims, reason] of cases) {
    it(`${label}: getUser decides (accepted if it accepts, refused if not), never cached, counted as ${reason}`, async () => {
      const seen: string[] = [];
      const local = { ...localPath(), fallbackLog: { record: (r: string) => { seen.push(r); } } };
      const app = appWith(local);
      const token = await tokenFor(ADMIN_ID, { claims });
      expect((await me(app, token)).status).toBe(401);
      expect(calls).toEqual(['getUser']);
      authAccepts.add(token);
      calls.length = 0;
      const accepted = await me(app, token);
      expect(accepted.status).toBe(200);
      expect(accepted.body.role).toBe('admin');
      expect(calls).toEqual(['getUser', 'resolveAccess']);
      calls.length = 0;
      expect((await me(app, token)).status).toBe(200);
      expect(calls).toEqual(['getUser', 'resolveAccess']); // still today's path: nothing was cached
      expect(local.cache.size).toBe(0);
      expect(seen).toEqual([reason, reason, reason]);
    });
  }

  it('an unknown kid, also after the one refetch: getUser decides; refetches stay at one per 60 s', async () => {
    const local = localPath();
    const app = appWith(local);
    expect((await me(app, await tokenFor(ADMIN_ID))).status).toBe(200);
    nowMs += 61_000;
    const stranger = await makeKey('kid-stranger');
    const token = await tokenFor(ADMIN_ID, { key: stranger });
    calls.length = 0;
    expect((await me(app, token)).status).toBe(401); // getUser refuses it
    expect(calls).toEqual(['getUser']);
    expect(jwks.fetches).toBe(2);
    authAccepts.add(token);
    calls.length = 0;
    nowMs += 1_000;
    expect((await me(app, token)).status).toBe(200); // getUser accepts it
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    expect(jwks.fetches).toBe(2); // inside the 60 s cooldown: no new fetch
    expect(local.cache.size).toBe(1); // only the first, locally verified answer
  });
});

describe('local mode: key set down or slow', () => {
  it('falls back to getUser on every request; a token getUser refuses is refused', async () => {
    jwks.down = true;
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    expect((await me(app, token)).status).toBe(401);
    expect(calls).toEqual(['getUser']);
    authAccepts.add(token);
    calls.length = 0;
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    expect(local.cache.size).toBe(0);
  });

  it('a verifier that throws is treated as an outage (today\'s path), never as success', async () => {
    const token = await tokenFor(ADMIN_ID);
    const local = { ...localPath(), verify: async () => { throw new Error('boom'); } };
    expect((await resolveFullAuth(token, { getUser, resolveAccess }, { local })).ok).toBe(false);
    authAccepts.add(token);
    expect((await resolveFullAuth(token, { getUser, resolveAccess }, { local })).ok).toBe(true);
    expect(calls).toEqual(['getUser', 'getUser', 'resolveAccess']);
  });
});

describe('revocation timing (controlled clock, TTL 60 s)', () => {
  it('sign-out: refused once the cached answer ages out (at most 60 s)', async () => {
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    expect((await me(app, token)).status).toBe(200); // cached at T0
    // Sign-out: the session row is gone, so the read-only check says slow and getUser refuses.
    staff.set(ADMIN_ID, { status: 'slow' });
    nowMs = T0 + 59_999;
    expect((await me(app, token)).status).toBe(200);
    nowMs = T0 + 60_000;
    expect((await me(app, token)).status).toBe(401);
  });

  it('allowlist removal: refused at once on the machine that served the edit', async () => {
    const local = localPath();
    const app = appWith(local);
    const viewerToken = await tokenFor(VIEWER_ID, { session: 2 });
    const adminToken = await tokenFor(ADMIN_ID);
    authAccepts.add(viewerToken);
    expect((await me(app, viewerToken)).status).toBe(200); // cached
    rpcAnswer = (fn) => fn === 'update_allowlist_entry' ? { data: { status: 'ok' }, error: null } : { data: null, error: { message: 'x' } };
    const edit = await request(app).patch(`/api/admin/allowlist/${ENTRY_ID}`).set('Authorization', `Bearer ${adminToken}`).send({ active: false });
    expect(edit.status).toBe(200);
    // The database now says: entry disabled.
    staff.set(VIEWER_ID, { status: 'slow' });
    access.set(VIEWER_ID, { ok: false, status: 403 });
    nowMs += 1; // no time to age out
    calls.length = 0;
    expect((await me(app, viewerToken)).status).toBe(403);
    expect(calls).toEqual(['staffCheck', 'getUser', 'resolveAccess', 'resolveShared']);
  });

  it('expiry: refused once the token expires (5 s clock tolerance), whatever the cache holds', async () => {
    const local = localPath();
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID, { claims: { exp: sec() + 30 } });
    expect((await me(app, token)).status).toBe(200);
    nowMs = T0 + 29_000;
    calls.length = 0;
    expect((await me(app, token)).status).toBe(200);
    expect(calls).toEqual([]); // cached
    nowMs = T0 + 36_000;
    expect((await me(app, token)).status).toBe(401);
  });
});

describe('the admin routes that change access clear the cache (each of them, also when the call fails)', () => {
  const routes: Array<[string, (app: ReturnType<typeof createApp>, token: string) => request.Test, string]> = [
    ['POST /api/admin/allowlist', (app, t) => request(app).post('/api/admin/allowlist').set('Authorization', `Bearer ${t}`).send({ email: 'new.person@dexity.com', role: 'viewer' }), 'add_allowlist_entry'],
    ['PATCH /api/admin/allowlist/:id', (app, t) => request(app).patch(`/api/admin/allowlist/${ENTRY_ID}`).set('Authorization', `Bearer ${t}`).send({ role: 'viewer' }), 'update_allowlist_entry'],
    ['POST /api/admin/allowlist/:id/handover', (app, t) => request(app).post(`/api/admin/allowlist/${ENTRY_ID}/handover`).set('Authorization', `Bearer ${t}`).send({ to_entry_id: ENTRY_ID_2 }), 'handover_allowlist_records'],
    ['PATCH /api/admin/members/:userId', (app, t) => request(app).patch(`/api/admin/members/${VIEWER_ID}`).set('Authorization', `Bearer ${t}`).send({ active: false }), 'update_membership'],
  ];
  for (const [label, call, rpc] of routes) {
    for (const outcome of ['ok', 'error', 'throw'] as const) {
      it(`${label} (${outcome})`, async () => {
        const local = localPath();
        const app = appWith(local);
        const adminToken = await tokenFor(ADMIN_ID);
        expect((await me(app, await tokenFor(VIEWER_ID, { session: 2 }))).status).toBe(200);
        expect((await me(app, await tokenFor(OTHER_ADMIN_ID, { session: 3 }))).status).toBe(200);
        expect((await me(app, adminToken)).status).toBe(200);
        expect(local.cache.size).toBe(3);
        rpcAnswer = (fn) => {
          if (fn !== rpc) return { data: null, error: { message: 'x' } };
          if (outcome === 'throw') throw new Error('network');
          if (outcome === 'error') return { data: null, error: { message: 'db' } };
          return { data: { status: 'ok', id: ENTRY_ID, moved: { roles: 0, candidates: 0, call_sessions: 0, ashby_job_mappings: 0, role_drafts: 0, interview_rounds: 0 } }, error: null };
        };
        const res = await call(app, adminToken);
        expect(res.status).toBe(outcome === 'ok' ? (label.startsWith('POST /api/admin/allowlist') && !label.includes('handover') ? 201 : 200) : 500);
        expect(calls).toContain(`rpc:${rpc}`);
        expect(local.cache.size).toBe(0);
      });
    }
  }

  it('a read-only admin route does not clear it', async () => {
    const local = localPath();
    const app = appWith(local);
    const adminToken = await tokenFor(ADMIN_ID);
    await request(app).get('/api/admin/allowlist').set('Authorization', `Bearer ${adminToken}`);
    expect(local.cache.size).toBe(1);
  });
});

// ═════════════════════════════════════════════════════════════════════
// 3. The live read-only check's parsing, and leaks
// ═════════════════════════════════════════════════════════════════════

describe('createDefaultStaffAccessCheck: anything but a well-formed ok is slow', () => {
  const answers: Array<[string, () => Promise<{ data: unknown; error: unknown }>, StaffAccessDecision]> = [
    ['ok', async () => ({ data: { status: 'ok', role: 'interviewer', active: true, org_id: 'org-1' }, error: null }), { status: 'ok', role: 'interviewer', orgId: 'org-1' }],
    ['ok without org_id', async () => ({ data: { status: 'ok', role: 'viewer', active: true }, error: null }), { status: 'ok', role: 'viewer', orgId: null }],
    ['slow', async () => ({ data: { status: 'slow' }, error: null }), { status: 'slow' }],
    ['error', async () => ({ data: null, error: { message: 'x' } }), { status: 'slow' }],
    ['ok with an error', async () => ({ data: { status: 'ok', role: 'admin', active: true }, error: { message: 'x' } }), { status: 'slow' }],
    ['unknown role', async () => ({ data: { status: 'ok', role: 'owner', active: true }, error: null }), { status: 'slow' }],
    ['inactive', async () => ({ data: { status: 'ok', role: 'admin', active: false }, error: null }), { status: 'slow' }],
    ['active not a boolean', async () => ({ data: { status: 'ok', role: 'admin', active: 'true' }, error: null }), { status: 'slow' }],
    ['an array', async () => ({ data: [{ status: 'ok', role: 'admin', active: true }], error: null }), { status: 'slow' }],
    ['a throw', async () => { throw new Error('down'); }, { status: 'slow' }],
  ];
  for (const [label, answer, expected] of answers) {
    it(label, async () => {
      const seen: Array<[string, unknown]> = [];
      setAuthSupabaseClient({ rpc: (fn: string, args: unknown) => { seen.push([fn, args]); return answer(); } } as never);
      const check = createDefaultStaffAccessCheck();
      expect(await check(ADMIN_ID, SESSION(1), EMAIL[ADMIN_ID])).toEqual(expected);
      expect(seen).toEqual([['staff_access_check', { p_user_id: ADMIN_ID, p_session_id: SESSION(1), p_email: EMAIL[ADMIN_ID] }]]);
    });
  }
});

describe('the read-only check: a time bound, a lifetime from its start, a missing function', () => {
  it(`a check slower than the bound (${STAFF_CHECK_TIMEOUT_MS} ms in production) takes today's path, and is aborted`, async () => {
    expect(STAFF_CHECK_TIMEOUT_MS).toBe(1_500);
    let aborted = false;
    const seen: string[] = [];
    const hung = (_u: string, _s: string, _e: string, signal?: AbortSignal) => new Promise<StaffAccessDecision>(() => {
      signal?.addEventListener('abort', () => { aborted = true; });
    });
    const local = { ...localPath(), staffCheck: hung, staffCheckTimeoutMs: 50, fallbackLog: { record: (r: string) => { seen.push(r); } } };
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    authAccepts.add(token);
    const t = performance.now();
    const res = await me(app, token);
    expect(res.status).toBe(200);
    expect(performance.now() - t).toBeLessThan(1_000);
    expect(calls).toEqual(['getUser', 'resolveAccess']);
    expect(aborted).toBe(true);
    expect(seen).toEqual(['check_timeout']);
    expect(local.cache.size).toBe(0);
  });

  it('the cached answer lives 60 s from when its check STARTED, however long the check took', async () => {
    const slowCheck = async (u: string, s2: string, e: string) => {
      const answer = await staffCheck(u, s2, e);
      nowMs += 1_200; // the check took 1.2 s
      return answer;
    };
    const local = { ...localPath(), staffCheck: slowCheck };
    const app = appWith(local);
    const token = await tokenFor(ADMIN_ID);
    expect((await me(app, token)).status).toBe(200); // started at T0, answered at T0 + 1.2 s
    staff.set(ADMIN_ID, { status: 'slow' }); // signed out meanwhile; getUser refuses the token
    nowMs = T0 + 59_999;
    expect((await me(app, token)).status).toBe(200);
    nowMs = T0 + 60_000;
    expect((await me(app, token)).status).toBe(401);
  });

  it('a missing function (PGRST202, 0182 not applied): one warning per process, fixed words; slow every time', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    try {
      setAuthSupabaseClient({ rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }) } as never);
      const check = createDefaultStaffAccessCheck();
      for (let i = 0; i < 3; i += 1) expect(await check(ADMIN_ID, SESSION(1), EMAIL[ADMIN_ID])).toEqual({ status: 'slow' });
      expect(lines).toEqual(['[auth] staff_access_check is missing (migration 0182 not applied): every sign-in check takes the remote path']);
      expect(await createDefaultStaffAccessCheck()(ADMIN_ID, SESSION(1), EMAIL[ADMIN_ID])).toEqual({ status: 'slow' });
      expect(lines).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('the default check passes the abort signal to the RPC when the client supports it', async () => {
    let signalSeen: AbortSignal | null = null;
    const builder = {
      abortSignal(signal: AbortSignal) { signalSeen = signal; return Promise.resolve({ data: { status: 'ok', role: 'viewer', active: true }, error: null }); },
      then: () => { throw new Error('not awaited directly when a signal is given'); },
    };
    setAuthSupabaseClient({ rpc: () => builder } as never);
    const controller = new AbortController();
    expect(await createDefaultStaffAccessCheck()(ADMIN_ID, SESSION(1), EMAIL[ADMIN_ID], controller.signal)).toEqual({ status: 'ok', role: 'viewer', orgId: null });
    expect(signalSeen).toBe(controller.signal);
  });
});

describe('the fallback counter: one line per reason per interval, fixed words and numbers', () => {
  it('writes the first occurrence at once, then the count since the last line, per reason', () => {
    const written: string[] = [];
    let t = 0;
    const log = createFallbackLog({ intervalMs: 300_000, now: () => t, write: (l) => written.push(l) });
    log.record('issuer');
    log.record('issuer');
    log.record('key_set');
    t = 299_999;
    log.record('issuer');
    expect(written).toEqual([
      '[auth] sign-in check fell back to the remote path: reason=issuer count=1 window_s=300',
      '[auth] sign-in check fell back to the remote path: reason=key_set count=1 window_s=300',
    ]);
    t = 300_000;
    log.record('issuer');
    expect(written[2]).toBe('[auth] sign-in check fell back to the remote path: reason=issuer count=3 window_s=300');
    expect(written).toHaveLength(3);
  });
});

describe('no token, token hash, email or user id in anything this slice writes', () => {
  it('logs, headers and error bodies stay clean across every path', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); }));
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
    try {
      process.env.SERVER_TIMING = 'on';
      const local = { ...localPath(), fallbackLog: createFallbackLog({ now }) }; // writes its lines
      const app = appWith(local);
      const admin = await tokenFor(ADMIN_ID);
      const shared = await tokenFor(SHARED_ID);
      const bad = await tokenFor(VIEWER_ID, { key: OTHER_KEY });
      authAccepts.add(shared);
      authAccepts.add(admin);
      const responses: request.Response[] = [];
      responses.push(await me(app, admin));
      responses.push(await me(app, admin));
      responses.push(await me(app, shared));
      responses.push(await me(app, bad));
      responses.push(await request(app).get('/api/roles').set('Authorization', `Bearer ${shared}`));
      responses.push(await me(app, await tokenFor(ADMIN_ID, { session: 5, claims: { iss: 'https://other-project.supabase.co/auth/v1' } })));
      jwks.down = true;
      nowMs += 11 * 60_000;
      responses.push(await me(app, await tokenFor(VIEWER_ID, { session: 4 })));
      rpcAnswer = () => ({ data: { status: 'ok' }, error: null });
      responses.push(await request(app).patch(`/api/admin/allowlist/${ENTRY_ID}`).set('Authorization', `Bearer ${admin}`).send({ active: false }));

      const secrets = [admin, shared, bad].flatMap((t) => [t, t.split('.')[2], createHash('sha256').update(t).digest('hex')]);
      const people = [...Object.values(EMAIL), ADMIN_ID, VIEWER_ID, SHARED_ID];
      for (const res of responses) {
        const headers = JSON.stringify(res.headers);
        for (const s of [...secrets, ...people]) expect(headers).not.toContain(s);
        // Staff answers only; never a refusal or a shared viewer's answer.
        if (res.status === 200 && res.body?.principal !== 'shared_viewer') {
          expect(res.headers['server-timing']).toMatch(/^auth;dur=\d+\.\d, db;dur=\d+\.\d, app;dur=\d+\.\d$/);
        } else {
          expect(res.headers['server-timing']).toBeUndefined();
        }
        if (res.status === 401 || res.status === 403) expect(res.body).toEqual(authErrorBody(res.status as 401 | 403));
        const body = JSON.stringify(res.body);
        for (const s of secrets) expect(body).not.toContain(s);
      }
      // The fallback lines were written (issuer, key_set), with fixed words and numbers only.
      const fallbackLines = lines.filter((l) => l.includes('fell back to the remote path'));
      expect(fallbackLines.some((l) => l.includes('reason=issuer'))).toBe(true);
      expect(fallbackLines.some((l) => l.includes('reason=key_set'))).toBe(true);
      for (const l of fallbackLines) expect(l).toMatch(/^\[auth\] sign-in check fell back to the remote path: reason=[a-z_]+ count=\d+ window_s=\d+$/);
      for (const line of lines) {
        for (const s of [...secrets, ...people]) expect(line).not.toContain(s);
      }
    } finally {
      for (const s of spies) s.mockRestore();
      writeSpy.mockRestore();
    }
  });
});
