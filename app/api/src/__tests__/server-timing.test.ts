/**
 * M045 S7 (2A): Server-Timing (auth, db, app) and X-Hello-Region on every API answer
 * (lib/server-timing.ts, wired first in app.ts), and the pass-through fetch of the shared client.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import {
  createServerTimingMiddleware,
  createTimedFetch,
  helloRegion,
  serverTimingEnabled,
  serverTimingReenter,
} from '../lib/server-timing.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: () => ({ select: () => ({ order: async () => ({ data: [], error: null }) }) }),
    rpc: async () => ({ data: null, error: { message: 'x' } }),
    auth: { getUser: async () => ({ data: { user: null }, error: { message: 'no' } }) },
    storage: { from: () => ({}) },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

const TIMING = /^auth;dur=\d+\.\d, db;dur=\d+\.\d, app;dur=\d+\.\d$/;
const parse = (header: string) => Object.fromEntries(header.split(', ').map((p) => {
  const [name, dur] = p.split(';dur=');
  return [name, Number(dur)];
}));

const ADMIN: AuthUser = { id: '0a0a0a0a-1111-4111-8111-111111111111', email: 'admin.person@dexity.com', aal: 'aal1', active: true, appRole: 'admin', orgId: null, emailVerified: true };
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIwYTBhMGEwYSJ9.c2lnbmF0dXJl';

afterEach(() => {
  delete process.env.FLY_REGION;
  delete process.env.SERVER_TIMING;
});

describe('switches', () => {
  it('SERVER_TIMING is on unless it says off', () => {
    expect(serverTimingEnabled(undefined)).toBe(true);
    expect(serverTimingEnabled('')).toBe(true);
    expect(serverTimingEnabled('on')).toBe(true);
    expect(serverTimingEnabled('yes')).toBe(true);
    expect(serverTimingEnabled('off')).toBe(false);
    expect(serverTimingEnabled(' OFF ')).toBe(false);
  });

  it('the region is sent only when it is a plain code', () => {
    expect(helloRegion('sin')).toBe('sin');
    expect(helloRegion(' SIN ')).toBe('sin');
    expect(helloRegion(undefined)).toBeNull();
    expect(helloRegion('')).toBeNull();
    expect(helloRegion('sin\r\nset-cookie: x=1')).toBeNull();
    expect(helloRegion('a.b')).toBeNull();
  });
});

describe('the real app', () => {
  function app() {
    setRateLimitStore(new MemoryRateLimitStore(10_000));
    return createApp({
      nodeEnv: 'test',
      webOrigin: 'http://localhost:5173',
      authDeps: { getUser: mockAuthGetUser(ADMIN, TOKEN) },
      auditSinkOverride: async () => {},
    });
  }

  it('a public answer: numbers only, auth 0, and the region', async () => {
    process.env.FLY_REGION = 'sin';
    const res = await request(app()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['server-timing']).toMatch(TIMING);
    expect(parse(res.headers['server-timing']).auth).toBe(0);
    expect(res.headers['x-hello-region']).toBe('sin');
  });

  it('an authenticated answer, a 401, a 404 and a CORS preflight all carry it', async () => {
    const a = app();
    const ok = await request(a).get('/api/admin/allowlist').set('Authorization', `Bearer ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['server-timing']).toMatch(TIMING);
    const t = parse(ok.headers['server-timing']);
    expect(t.app).toBeGreaterThanOrEqual(t.auth);
    const denied = await request(a).get('/api/admin/allowlist').set('Authorization', 'Bearer nope.nope.nope-nope-nope');
    expect(denied.status).toBe(401);
    expect(denied.headers['server-timing']).toMatch(TIMING);
    const missing = await request(a).get('/api/nothing-here').set('Authorization', `Bearer ${TOKEN}`);
    expect(missing.headers['server-timing']).toMatch(TIMING);
    const preflight = await request(a).options('/api/roles').set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST');
    expect(preflight.headers['server-timing']).toMatch(TIMING);
  });

  it('no region header without a valid FLY_REGION', async () => {
    process.env.FLY_REGION = 'sin;evil';
    const res = await request(app()).get('/api/health');
    expect(res.headers['x-hello-region']).toBeUndefined();
  });

  it('SERVER_TIMING=off: neither header', async () => {
    process.env.SERVER_TIMING = 'off';
    process.env.FLY_REGION = 'sin';
    const res = await request(app()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['server-timing']).toBeUndefined();
    expect(res.headers['x-hello-region']).toBeUndefined();
  });
});

describe('db time: the pass-through fetch', () => {
  function delayedFetch(ms: number) {
    const seen: Array<[unknown, unknown]> = [];
    const response = new Response('[]', { status: 200 });
    const base = (async (input: unknown, init?: unknown) => {
      seen.push([input, init]);
      await new Promise((r) => setTimeout(r, ms));
      return response;
    }) as unknown as typeof fetch;
    return { base, seen, response };
  }

  it('passes the arguments through and returns the very same Response', async () => {
    const { base, seen, response } = delayedFetch(0);
    const timed = createTimedFetch(base);
    const init = { method: 'POST', headers: { apikey: 'k' }, body: '{}' };
    const url = 'https://test-project.supabase.co/rest/v1/rpc/x';
    expect(await timed(url, init)).toBe(response);
    expect(seen).toEqual([[url, init]]);
  });

  it('without a base it calls the platform fetch at call time, as supabase-js does', async () => {
    const response = new Response('ok');
    const stub = vi.fn(async () => response);
    vi.stubGlobal('fetch', stub);
    try {
      expect(await createTimedFetch()('https://x.test/rest/v1/t', { method: 'GET' })).toBe(response);
      expect(stub).toHaveBeenCalledWith('https://x.test/rest/v1/t', { method: 'GET' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('counts PostgREST calls of the request, also after the JSON body parser; never Auth calls', async () => {
    const { base } = delayedFetch(30);
    const timed = createTimedFetch(base);
    const app = express();
    app.use(createServerTimingMiddleware({ enabled: true, region: null }));
    app.use(express.json());
    app.use(serverTimingReenter);
    app.post('/rest', async (_req, res) => {
      await timed('https://test-project.supabase.co/rest/v1/candidates?select=id');
      await timed('https://test-project.supabase.co/rest/v1/rpc/staff_access_check', { method: 'POST' });
      res.json({ ok: true });
    });
    app.post('/auth', async (_req, res) => {
      await timed('https://test-project.supabase.co/auth/v1/user');
      res.json({ ok: true });
    });
    const rest = await request(app).post('/rest').send({ a: 1 });
    expect(parse(rest.headers['server-timing']).db).toBeGreaterThanOrEqual(50);
    const auth = await request(app).post('/auth').send({ a: 1 });
    expect(parse(auth.headers['server-timing']).db).toBe(0);
  });

  it('a call outside any request counts nowhere and still works', async () => {
    const { base, response } = delayedFetch(0);
    expect(await createTimedFetch(base)('https://x.test/rest/v1/t')).toBe(response);
  });

  it('two requests in parallel keep their own db time', async () => {
    const app = express();
    app.use(createServerTimingMiddleware({ enabled: true, region: null }));
    app.get('/slow', async (_req, res) => {
      await createTimedFetch(delayedFetch(60).base)('https://x.test/rest/v1/a');
      res.json({});
    });
    app.get('/none', async (_req, res) => {
      await new Promise((r) => setTimeout(r, 30));
      res.json({});
    });
    const [slow, none] = await Promise.all([request(app).get('/slow'), request(app).get('/none')]);
    expect(parse(slow.headers['server-timing']).db).toBeGreaterThanOrEqual(50);
    expect(parse(none.headers['server-timing']).db).toBe(0);
  });
});
