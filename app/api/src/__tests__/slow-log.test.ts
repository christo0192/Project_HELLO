/** One line for a slow database call and one for a slow request: what it holds, what it never holds, and how many. */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createServerTimingMiddleware, createTimedFetch, markAuthStart } from '../lib/server-timing.js';
import {
  MOUNTS_WITH_AN_ID, SLOW_LOG_MAX_LINES, SLOW_LOG_MAX_PER_NAME, SLOW_LOG_WINDOW_MS,
  dbCallName, readDbSlowCallLogMs, readSlowRequestLogMs, reportSlowDbCall, routePattern,
} from '../lib/slow-log.js';

const PERSON = 'made-up-person';
const ID = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
const BASE = 'https://made-up.invalid/rest/v1';
let lines: Array<Record<string, unknown>> = [];
const of = (event: string) => lines.filter((l) => l.event === event);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  lines = [];
  vi.spyOn(console, 'warn').mockImplementation((l: unknown) => { lines.push(JSON.parse(String(l))); });
});
afterEach(() => {
  vi.advanceTimersByTime(SLOW_LOG_WINDOW_MS); // the next test starts with an empty minute
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the two limits', () => {
  it.each([readDbSlowCallLogMs, readSlowRequestLogMs])('1000 unless a number is given, 0 is off, never below 50', (read) => {
    expect([undefined, '', '  ', 'fast', '-5', '1e3', '2.5'].map((v) => read(v))).toEqual(Array(7).fill(1000));
    expect(read('0')).toBe(0);
    expect(read(' 2500 ')).toBe(2500);
    expect(read('3')).toBe(50);
  });
});

describe('a slow database call', () => {
  const answered = (status = 200, afterMs = 0) => (async () => {
    if (afterMs > 0) { const end = performance.now() + afterMs; while (performance.now() < end) { /* the clock is real here */ } }
    return new Response('[]', { status });
  }) as unknown as typeof fetch;

  it('is named by kind and table or function, never by its filters', async () => {
    expect(dbCallName(`${BASE}/candidates?name=eq.${PERSON}`, undefined)).toEqual({ kind: 'read', target: 'candidates' });
    expect(dbCallName(`${BASE}/candidates?id=eq.${ID}`, 'PATCH')).toEqual({ kind: 'write', target: 'candidates' });
    expect(dbCallName(`${BASE}/rpc/claim_job`, 'POST')).toEqual({ kind: 'function', target: 'claim_job' });
    expect(dbCallName(`${BASE}/${ID}/x`, 'GET')).toEqual({ kind: 'read', target: 'other' });
  });

  it('writes one line with these fields and no others, and gives back the same answer', async () => {
    const response = await createTimedFetch(answered(206, 6), 1)(`${BASE}/candidates?name=eq.${PERSON}&id=eq.${ID}`, { method: 'GET' });
    expect(response.status).toBe(206);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(['component', 'duration_ms', 'event', 'kind', 'level', 'status', 'target']);
    expect(lines[0]).toMatchObject({ event: 'db_call_slow', kind: 'read', target: 'candidates', status: 206 });
    expect(JSON.stringify(lines)).not.toMatch(new RegExp(`${PERSON}|${ID}|eq\\.`));
  });

  it('that never got an answer is a line with status 0, and still fails', async () => {
    const lost = (async () => { await answered(200, 6)(''); throw new Error('lost'); }) as unknown as typeof fetch;
    await expect(createTimedFetch(lost, 1)(`${BASE}/rpc/claim_job`, { method: 'POST' })).rejects.toThrow('lost');
    expect(lines[0]).toMatchObject({ kind: 'function', target: 'claim_job', status: 0 });
  });

  it('a fast call, a switched-off limit and a call that is not the database write nothing', async () => {
    await createTimedFetch(answered(), 60_000)(`${BASE}/candidates`);
    await createTimedFetch(answered(200, 6), 0)(`${BASE}/candidates`);
    await createTimedFetch(answered(200, 6), 1)('https://made-up.invalid/auth/v1/user');
    expect(lines).toEqual([]);
  });

  it('a slow minute writes at most 30 lines and 5 for one name; the rest is counted once, and the next minute starts again', () => {
    for (let i = 0; i < 100; i += 1) reportSlowDbCall(`${BASE}/busy`, 'GET', 2_000 + i, 200);
    expect(of('db_call_slow')).toHaveLength(SLOW_LOG_MAX_PER_NAME);
    for (let i = 0; i < 100; i += 1) reportSlowDbCall(`${BASE}/t_${i}`, 'GET', 1_500, 200);
    expect(of('db_call_slow')).toHaveLength(SLOW_LOG_MAX_LINES);
    expect(of('db_call_slow_held_back')).toHaveLength(0);

    vi.advanceTimersByTime(SLOW_LOG_WINDOW_MS);
    expect(of('db_call_slow_held_back')).toEqual([{ level: 'warn', component: 'db', event: 'db_call_slow_held_back', count: 170, slowest_ms: 2_099 }]);
    reportSlowDbCall(`${BASE}/busy`, 'GET', 2_000, 200);
    expect(of('db_call_slow')).toHaveLength(SLOW_LOG_MAX_LINES + 1);
  });
});

describe('a slow request', () => {
  /** Holds the thread, so the real clock moves while the timers of the cap stay fake. */
  const work = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* wait */ } };

  function app(slowRequestMs: number, enabled = false) {
    const a = express();
    a.use(createServerTimingMiddleware({ enabled, region: null, slowRequestMs }));
    a.use((req, _res, next) => { markAuthStart(req); next(); });
    a.get('/api/health', (_req, res) => { work(6); res.json({ ok: true }); });
    a.use('/api/closed', (_req, res) => { work(6); res.status(401).end(); });
    const candidates = express.Router();
    candidates.get('/', (_req, res) => { work(6); res.json([]); });
    candidates.get('/:id', (_req, res) => { work(6); res.json({}); });
    candidates.get('/:id/broken', (_req, _res, next) => { work(6); next(new Error(PERSON)); });
    a.use('/api/candidates', candidates);
    const chat = express.Router();
    chat.get('/conversations/:id/events', (_req, res) => { work(6); res.json({}); });
    const pictures = express.Router();
    pictures.get('/:name', (_req, res) => { work(6); res.json({}); });
    chat.use('/conversations/:id/pictures', pictures);
    a.use('/api/hiku', chat);
    a.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({}); });
    return a;
  }

  it('is named by its route pattern, with these fields and no others', async () => {
    await request(app(1)).get(`/api/candidates/${ID}?name=${PERSON}`);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(['auth_ms', 'component', 'db_ms', 'event', 'level', 'method', 'route', 'status', 'total_ms']);
    expect(lines[0]).toMatchObject({ event: 'request_slow', method: 'GET', route: '/api/candidates/:id', status: 200, db_ms: 0 });
    expect(lines[0]!.total_ms as number).toBeGreaterThanOrEqual(5);
  });

  it('keeps its pattern when the error handler answers, and under a mount that holds an id', async () => {
    const a = app(1);
    await request(a).get(`/api/candidates/${PERSON}/broken`);
    await request(a).get(`/api/hiku/conversations/${PERSON}/pictures/${PERSON}`);
    await request(a).get('/api/candidates');
    await request(a).get(`/api/closed/${PERSON}`);
    expect(lines.map((l) => [l.route, l.status])).toEqual([
      ['/api/candidates/:id/broken', 500],
      ['/api/hiku/conversations/:id/pictures/:name', 200],
      ['/api/candidates', 200],
      ['(no route)', 401],
    ]);
    expect(JSON.stringify(lines)).not.toContain(PERSON);
  });

  it('health checks and the held-open chat poll write nothing; nor does a fast request or a limit of 0', async () => {
    await request(app(1)).get('/api/health');
    await request(app(1)).get(`/api/hiku/conversations/${ID}/events`);
    await request(app(60_000)).get('/api/candidates');
    await request(app(0)).get('/api/candidates');
    expect(lines).toEqual([]);
  });

  it('adds no header of its own', async () => {
    const res = await request(app(1)).get('/api/candidates');
    expect(res.headers['server-timing']).toBeUndefined();
  });

  it('an unknown mount word that could be a value is not written', () => {
    const pattern = (originalUrl: string, own: string) => routePattern({ originalUrl, route: { path: own } } as never);
    expect(pattern(`/api/things/${ID}/deep/x9`, '/:n')).toBe('/api/things/:id/deep/:n');
    expect(pattern('/api/r1/book/slots?x=1', '/slots')).toBe('/api/r1/book/slots');
  });

  it('every mount with an id in its path is known by its pattern', () => {
    const src = path.resolve(import.meta.dirname, '..');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
    const found = files.flatMap((f) => [...readFileSync(path.join(src, f), 'utf8').matchAll(/\.use\(\s*['"`]([^'"`]*:[A-Za-z][^'"`]*)['"`]/g)].map((m) => m[1]!));
    expect(found.length).toBeGreaterThan(0);
    const unknown = found.filter((mount) => !MOUNTS_WITH_AN_ID.some((known) => known.endsWith(mount) || mount.startsWith(known)
      || known.endsWith(mount.split('/').slice(0, 3).join('/'))));
    expect(unknown, 'add its full pattern to MOUNTS_WITH_AN_ID in lib/slow-log.ts').toEqual([]);
  });
});

describe('the shared client', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
  const ask = async (limit: string) => {
    vi.stubEnv('SUPABASE_URL', 'https://made-up.invalid');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'made-up');
    vi.stubEnv('DB_SLOW_CALL_LOG_MS', limit);
    vi.stubEnv('SLOW_REQUEST_LOG_MS', '0');
    vi.stubGlobal('fetch', async () => {
      const end = performance.now() + 60; while (performance.now() < end) { /* wait */ }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.resetModules();
    const { supabase } = await import('../lib/supabase.js');
    return supabase.from('candidates').select('id').eq('name', PERSON);
  };

  it('reports its own slow calls, and none with the limit at 0', async () => {
    expect((await ask('50')).error).toBeNull();
    expect(lines).toEqual([expect.objectContaining({ event: 'db_call_slow', kind: 'read', target: 'candidates', status: 200 })]);
    lines = [];
    expect((await ask('0')).data).toEqual([]);
    expect(lines).toEqual([]);
  });
});
