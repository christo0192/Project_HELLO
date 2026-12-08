/**
 * M035 S06 T5: Lexy's public booking link through the REAL application (createApp).
 *
 *  - DARK: with the public flag off, unset or malformed, or R1 or Meet off, every one of the seven
 *    operations answers 503 booking_disabled, no-store, even for a malformed or oversized body and
 *    with the IP limiters exhausted, having touched no database client, auth verifier, audit sink,
 *    limiter bucket, queue or vendor (the early boundary runs before all of them).
 *  - PUBLIC BY EXACT PATH: no bearer token is needed; HEAD, other verbs, trailing slashes, other
 *    letter case and suffixes stay behind recruiter authentication (401).
 *  - ON (injected world ports through `r1BookDeps`, one shared fake clock): book and replay, the 4 KB
 *    parser's closed 400, the existing global and /api/r1 limiters (429, no-store) without spending
 *    the start, Meet-exchange or phone buckets, the S07 GET shapes, the closed error boundary, one
 *    identical floored not_found across refusal causes, and IP buckets that forged forwarding
 *    headers cannot select.
 *  - ON through the production readers (process.env): the boundary lets the request reach the
 *    router, which reads the (mocked) service-role client.
 * Synthetic data only; the fetch tripwire stays at zero hits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

const mocks = vi.hoisted(() => ({ calls: [] as string[], current: null as any }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      mocks.calls.push(`from:${table}`);
      if (!mocks.current) throw new Error('r1-book-app: database touched');
      return mocks.current.from(table);
    },
    rpc: (fn: string, args: unknown) => {
      mocks.calls.push(`rpc:${fn}`);
      if (!mocks.current) throw new Error('r1-book-app: database touched');
      return mocks.current.rpc(fn, args);
    },
    storage: { from: () => { mocks.calls.push('storage'); throw new Error('r1-book-app: storage touched'); } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

process.env.RATE_LIMIT_IP = '100000';
process.env.RATE_LIMIT_DEFAULT = '100000';

import { createApp } from '../app.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { R1_CANDIDATE_LIMIT } from '../lib/r1/rate-limit.js';
import { R1_MEET_ENV_VARIABLES } from '../lib/r1/meet/config.js';
import { mintR1MeetGridToken, r1MeetThrottleDigest } from '../lib/r1/meet/public/tokens.js';
import { R1_BOOK_OPERATIONS, type R1BookRouterDeps } from '../routes/r1-book.js';
import { R1_PUBLIC_SLOTS_CACHE_MS } from '../lib/r1/meet/public/slots-service.js';
import { R1_PUBLIC_TEMPLATE_CACHE_MS } from '../lib/r1/meet/public/consent-template.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

/** Records every bucket a limiter touches, so a test can say which buckets a request spent. */
class RecordingStore extends MemoryRateLimitStore {
  readonly keys = new Set<string>();
  override set(key: string, entry: Parameters<MemoryRateLimitStore['set']>[1]): void {
    this.keys.add(key);
    super.set(key, entry);
  }
}

const ORIGIN = 'http://localhost:5173';
const CORRELATION = '1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b';
const disabled = { error: 'booking_disabled' };
/** An empty bucket that cannot refill during the test (its last refill lies in the future). */
const EXHAUSTED = () => ({ tokens: 0, lastRefill: Date.now() + 3_600_000 });
const unavailable = { error: 'temporarily_unavailable' };

let store: RecordingStore;
let getUser: ReturnType<typeof vi.fn>;
let audit: ReturnType<typeof vi.fn>;
let restoreFetch: (() => void) | null = null;
let fetchHits = 0;

function appWith(r1BookDeps?: R1BookRouterDeps) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: ORIGIN,
    authDeps: { getUser: getUser as never },
    auditSinkOverride: audit as never,
    ...(r1BookDeps ? { r1BookDeps } : {}),
  });
}

/** Every Meet and public variable blank, then exactly what a case sets (vi.stubEnv restores them). */
function stubEnv(values: Record<string, string>): void {
  for (const name of R1_MEET_ENV_VARIABLES) vi.stubEnv(name, '');
  vi.stubEnv('R1_ENABLED', '');
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
}

// Credential-shaped values are built at run time; none is a real secret.
const MEET_ON: Record<string, string> = {
  R1_ENABLED: 'true',
  R1_MEET_ENABLED: 'true',
  RECALL_API_KEY: 'recall-canary-' + 'k'.repeat(20),
  RECALL_WEBHOOK_SECRET: 'whsec' + '_' + randomBytes(32).toString('base64'),
  R1_MEET_ASHBY_DEX_USER_ID: '5e1d0c9b-8a7f-4e6d-9c5b-4a3f2e1d0c9b',
  R1_MEET_SERVICE_USER_ID: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  WEB_ORIGIN: 'https://hello.example.test',
};
const PUBLIC_ON: Record<string, string> = {
  ...MEET_ON,
  R1_MEET_PUBLIC_BOOKING_ENABLED: 'true',
  R1_MEET_GOOGLE_DEX_EMAIL: 'lexy@hello.example.test',
  R1_MEET_GOOGLE_OAUTH_CLIENT_ID: ['hello', 'r1', 'public'].join('-') + '.apps.googleusercontent.com',
  R1_MEET_GOOGLE_OAUTH_CLIENT_SECRET: 'canary-cs-' + 's'.repeat(30),
  R1_MEET_GOOGLE_OAUTH_REFRESH_TOKEN: 'canary-rt-' + 'r'.repeat(40),
};

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.current = null;
  store = new RecordingStore();
  setRateLimitStore(store);
  getUser = vi.fn(async () => ({ data: { user: null }, error: { message: 'no' } }));
  audit = vi.fn(async () => undefined);
  fetchHits = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => { fetchHits++; throw new Error('r1-book-app: network forbidden'); }) as typeof fetch;
  restoreFetch = () => { globalThis.fetch = previous; };
  vi.stubEnv('TRUSTED_PROXY', '');
  stubEnv({});
});

afterEach(() => {
  restoreFetch?.();
  vi.unstubAllEnvs();
  expect(fetchHits).toBe(0);
});

function hit(app: ReturnType<typeof createApp>, method: string, path: string) {
  return method === 'GET' ? request(app).get(path) : request(app).post(path);
}

function expectUntouched() {
  expect(mocks.calls).toEqual([]);
  expect(getUser).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
}

describe('dark: every operation answers 503 booking_disabled before anything else', () => {
  const OFF: Array<[string, Record<string, string>]> = [
    ['flag unset', {}],
    ['flag "false"', { ...PUBLIC_ON, R1_MEET_PUBLIC_BOOKING_ENABLED: 'false' }],
    ['flag malformed ("TRUE")', { ...PUBLIC_ON, R1_MEET_PUBLIC_BOOKING_ENABLED: 'TRUE' }],
    ['flag on, Meet off', { ...PUBLIC_ON, R1_MEET_ENABLED: '' }],
    ['flag on, R1 off', { ...PUBLIC_ON, R1_ENABLED: 'false' }],
    ['flag on, a public knob invalid', { ...PUBLIC_ON, R1_MEET_PUBLIC_SLOT_MINUTES: '7' }],
    ['flag on, Google credentials missing', { ...PUBLIC_ON, R1_MEET_GOOGLE_OAUTH_REFRESH_TOKEN: '' }],
  ];

  it.each(OFF)('%s', async (_label, env) => {
    stubEnv(env);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = appWith();
    for (const op of R1_BOOK_OPERATIONS) {
      for (const body of [undefined, '{"broken":', JSON.stringify({ pad: 'x'.repeat(8000) }), '[]']) {
        const call = hit(app, op.method, op.path).set('Origin', ORIGIN);
        const response = body === undefined ? await call : await call.set('Content-Type', 'application/json').send(body);
        expect(response.status, `${op.method} ${op.path}`).toBe(503);
        expect(response.body).toEqual(disabled);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['retry-after']).toBeUndefined();
        // CORS ran first (the boundary sits after it), the limiters never did.
        expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
        expect(response.headers['x-ratelimit-limit']).toBeUndefined();
      }
    }
    expectUntouched();
    expect([...store.keys]).toEqual([]);
  });

  it('wins over exhausted global and /api/r1 limiter state', async () => {
    const app = appWith();
    for (const key of ['global:ip:127.0.0.1', 'r1:127.0.0.1']) store.set(key, EXHAUSTED());
    store.keys.clear();
    for (const op of R1_BOOK_OPERATIONS) {
      const response = await hit(app, op.method, op.path).send(op.method === 'POST' ? {} : undefined);
      expect(response.status).toBe(503); expect(response.body).toEqual(disabled);
    }
    expect([...store.keys]).toEqual([]);
    // Control: a non-booking route behind the same limiter is refused by it.
    expect((await request(app).post('/api/r1/status').send({})).status).toBe(429);
    expectUntouched();
  });

  it('building the app twice and serving many dark requests creates and registers nothing', async () => {
    appWith();
    const app = appWith();
    for (let i = 0; i < 25; i++) await request(app).get('/api/r1/book/slots');
    expectUntouched();
    expect([...store.keys]).toEqual([]);
  });
});

describe('public by exact path only', () => {
  const MISSES: Array<[string, string]> = [
    ['head', '/api/r1/book/slots'], ['head', '/api/r1/book/consent-template'], ['get', '/api/r1/book'],
    ['post', '/api/r1/book/slots'], ['post', '/api/r1/book/consent-template'], ['put', '/api/r1/book'],
    ['patch', '/api/r1/book/manage'], ['delete', '/api/r1/book/manage/cancel'], ['get', '/api/r1/book/manage'],
    ['post', '/api/r1/book/'], ['get', '/api/r1/book/slots/'], ['post', '/api/r1/BOOK'], ['get', '/api/r1/Book/Slots'],
    ['post', '/api/r1/book/manage/move/extra'], ['post', '/api/r1/booking'], ['post', '/api/r1/book/manage/'],
    ['get', '/api/r1/book/slots.json'], ['post', '/api/internal/r1/book'],
  ];

  it.each([['dark', false], ['on', true]] as const)('near misses stay behind recruiter authentication (%s)', async (_label, on) => {
    const w = createR1MeetPublicBookingWorld();
    const app = appWith(on ? { db: w.client as never, config: () => w.publicConfig, now: w.now, monotonicNow: w.monotonicNow,
      sleep: w.sleep, log: w.log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall, enqueue: w.enqueue } : undefined);
    for (const [method, path] of MISSES) {
      const response = await (request(app) as any)[method](path).send(method === 'head' || method === 'get' ? undefined : {});
      expect(response.status, `${method} ${path}`).toBe(401);
      if (method !== 'head') expect(response.body.error.type, `${method} ${path}`).toBe('authentication_error');
      expect(response.body?.error, `${method} ${path}`).not.toBe('booking_disabled');
    }
    expect(w.db.calls).toEqual([]);
    expect(mocks.calls).toEqual([]);
  });

  it('an OPTIONS preflight keeps the existing CORS answer', async () => {
    const response = await request(appWith()).options('/api/r1/book').set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.body).toEqual({});
    expectUntouched();
  });
});

/** The world's ports, injected through createApp; the boundary and router share its fake clock. */
function onWorld() {
  const w = createR1MeetPublicBookingWorld();
  const bookingId = fixtureId();
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => w.publicConfig, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep,
    log: w.log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall, enqueue: w.enqueue,
    randomUuid: () => bookingId,
  };
  return { w, deps, app: appWith(deps), bookingId };
}

describe('on: the seven operations through createApp', () => {
  it('books without a bearer token, replays the same 201, and passes both IP limiters only', async () => {
    const { w, app } = onWorld();
    const body = w.bookBody();
    const first = await request(app).post('/api/r1/book').set('User-Agent', 'world-browser').send(body);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ status: 'booked', start_at: body.slot_start, end_at: '2030-01-01T06:45:00.000Z' });
    expect(first.headers['cache-control']).toBe('no-store');
    const replay = await request(app).post('/api/r1/book').send(body);
    expect(replay.status).toBe(201); expect(replay.body).toEqual(first.body);
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(w.db.tables.interview_round_consents[0]!.proof).toMatchObject({ ip_prefix: '127.0.0.0/24', user_agent: 'world-browser' });
    expect((await request(app).post('/api/r1/book/manage').send({ token: 'D'.repeat(43) })).status).toBe(404);
    expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
    expect((await request(app).get('/api/r1/book/consent-template')).status).toBe(200);
    // Only the global and the /api/r1 per-IP buckets: never the start, Meet-exchange or phone ones.
    expect([...store.keys].sort()).toEqual(['global:ip:127.0.0.1', 'r1:127.0.0.1']);
    expect(getUser).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual([]);
    const text = inspect([first.body, first.headers, w.logs, w.db.tables.r1_meet_bookings, w.db.tables.job_queue], { depth: null });
    for (const marker of Object.values(w.typed)) expect(text).not.toContain(marker);
  });

  it.each([
    ['malformed JSON', '{"request_id":', 'application/json'],
    ['an array', '[]', 'application/json'],
    ['a non-JSON body', 'name=x', 'application/x-www-form-urlencoded'],
    ['an unknown consent key', null, 'application/json'],
    ['more than 4 KB of UTF-8', 'utf8', 'application/json'],
  ])('%s answers the closed 400 invalid_request', async (_label, raw, type) => {
    const { w, app } = onWorld();
    const body = w.bookBody() as Record<string, any>;
    const text = raw === null ? JSON.stringify({ ...body, consent: { ...body.consent, also: true } })
      : raw === 'utf8' ? (() => { const json = JSON.stringify({ ...body, name: 'é'.repeat(100) }); return json + ' '.repeat(4100 - Buffer.byteLength(json)); })()
        : raw;
    const response = await request(app).post('/api/r1/book').set('Content-Type', type).send(text);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(w.db.calls).toEqual([]);
  });

  it('a body of exactly 4096 bytes is accepted, 4097 bytes refused', async () => {
    const { w, app } = onWorld();
    const pad = (bytes: number) => { const json = JSON.stringify(w.bookBody()); return json + ' '.repeat(bytes - Buffer.byteLength(json)); };
    expect((await request(app).post('/api/r1/book').set('Content-Type', 'application/json').send(pad(4097))).body)
      .toEqual({ error: 'invalid_request' });
    expect((await request(app).post('/api/r1/book').set('Content-Type', 'application/json').send(pad(4096))).status).toBe(201);
  });

  it('the existing limiters answer 429 with no-store, before any booking read', async () => {
    const { w, app } = onWorld();
    // The /api/r1 per-IP bucket (R1_CANDIDATE_LIMIT a window) is already spent by this address.
    expect(R1_CANDIDATE_LIMIT).toBeGreaterThan(0);
    store.set('r1:127.0.0.1', EXHAUSTED());
    const calls = w.db.calls.length;
    for (const op of R1_BOOK_OPERATIONS) {
      const response = await hit(app, op.method, op.path).send(op.method === 'POST' ? {} : undefined);
      expect(response.status, op.path).toBe(429);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['retry-after']).toMatch(/^\d+$/);
    }
    expect(w.db.calls.length).toBe(calls);
    expect([...store.keys].sort()).toEqual(['global:ip:127.0.0.1', 'r1:127.0.0.1']);
    // The global per-IP limiter covers them too.
    setRateLimitStore(store = new RecordingStore());
    store.set('global:ip:127.0.0.1', EXHAUSTED());
    const global = await request(app).post('/api/r1/book').send(w.bookBody());
    expect(global.status).toBe(429); expect(global.headers['cache-control']).toBe('no-store');
  });

  it('GETs answer the S07 shapes, fully_booked when nothing admits, 503 when settings are off', async () => {
    const { w, app } = onWorld();
    // R1_MEET_PUBLIC_SINGLE_CONSENT unset (the default, owner 2026-12-07): the notice offers the one
    // consent checkbox (`agreement`); `off`: exactly the five-box answer of before (migration 0163).
    const notice = await request(app).get('/api/r1/book/consent-template');
    expect(Object.keys(notice.body).sort()).toEqual(['agreement', 'body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version']);
    expect(Object.keys(notice.body.agreement)).toEqual(['id', 'version', 'text']);
    w.source.R1_MEET_PUBLIC_SINGLE_CONSENT = 'off';
    const fiveBox = await request(app).get('/api/r1/book/consent-template');
    expect(Object.keys(fiveBox.body).sort()).toEqual(['body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version']);
    const { agreement: _agreement, ...rest } = notice.body as Record<string, unknown>;
    expect(fiveBox.body).toEqual(rest);
    delete w.source.R1_MEET_PUBLIC_SINGLE_CONSENT;
    const grid = await request(app).get('/api/r1/book/slots');
    expect(Object.keys(grid.body)).toEqual(['timezone', 'slot_minutes', 'generated_at', 'grid_token', 'fully_booked', 'days']);
    // The router caches the grid for 5 s and the notice for 30 s (S06-DRK-2): changes show after that.
    w.db.settings.admits = false; w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    expect((await request(app).get('/api/r1/book/slots')).body.fully_booked).toBe(true);
    w.db.settings.admits = true; w.db.settings.paused = true; w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    const paused = await request(app).get('/api/r1/book/slots');
    expect(paused.status).toBe(503); expect(paused.body).toEqual(unavailable); expect(paused.headers['retry-after']).toBe('60');
    w.db.tables.interview_round_consent_templates.length = 0;
    expect((await request(app).get('/api/r1/book/consent-template')).status).toBe(200);
    w.advance(R1_PUBLIC_TEMPLATE_CACHE_MS);
    expect((await request(app).get('/api/r1/book/consent-template')).body).toEqual(unavailable);
  });

  it('the error boundary drops hostile driver and vendor text', async () => {
    const { w, app } = onWorld();
    const hostile = `<img src=x onerror=alert(1)> ${w.typed.email} ${w.typed.phone}`;
    w.scriptRpc('r1_meet_public_capacity', { data: null, error: { code: '42P01', message: hostile } });
    const grid = await request(app).get('/api/r1/book/slots');
    expect(grid.status).toBe(503); expect(grid.body).toEqual(unavailable);
    w.scriptAshby('candidate.search', new Error(hostile));
    const book = await request(app).post('/api/r1/book').send(w.bookBody());
    expect(book.status).toBe(503); expect(book.body).toEqual(unavailable);
    const seen = inspect([grid.body, grid.headers, book.body, book.headers, w.logs], { depth: null });
    expect(seen).not.toContain('onerror'); expect(seen).not.toContain(w.typed.email); expect(seen).not.toContain(w.typed.phone);
  });

  it('forged forwarding headers cannot pick the IP bucket (no trust, or a proxy range that is not the peer)', async () => {
    for (const trusted of ['', '10.0.0.0/8']) {
      vi.stubEnv('TRUSTED_PROXY', trusted);
      const { w, app } = onWorld();
      await request(app).post('/api/r1/book').set('X-Forwarded-For', '203.0.113.9, 198.51.100.1')
        .set('Fly-Client-IP', '198.51.100.4').set('Forwarded', 'for=198.51.100.6').send(w.bookBody());
      const keys = w.db.calls.find((c) => c.name === 'r1_meet_public_throttle_hit')!.args!.p_keys as string[];
      // The socket address (IPv4-mapped on a dual-stack listener, normalised by getClientIp).
      expect(keys, trusted).toContain(r1MeetThrottleDigest('ip', '127.0.0.1', w.source));
      for (const forged of ['203.0.113.9', '198.51.100.1', '198.51.100.4', '198.51.100.6']) {
        expect(keys).not.toContain(r1MeetThrottleDigest('ip', forged, w.source));
      }
    }
  });
});

describe('on: one indistinguishable not_found across refusal causes (fake clock, fixed rate and correlation state)', () => {
  it('honeypot, too-young grid token, no match and an unknown manage token look the same, each after the 2000 ms floor', async () => {
    const answers: Array<{ status: number; body: unknown; headers: Record<string, unknown>; elapsed: number }> = [];
    const causes: Array<(w: ReturnType<typeof createR1MeetPublicBookingWorld>) => [string, unknown]> = [
      (w) => ['/api/r1/book', { ...w.bookBody(), website: 'x' }],
      (w) => ['/api/r1/book', { ...w.bookBody(), grid_token: mintR1MeetGridToken(w.now() - 1000, w.source) }],
      (w) => { w.scriptAshby('candidate.search', []); return ['/api/r1/book', w.bookBody()]; },
      () => ['/api/r1/book/manage', { token: 'C'.repeat(43) }],
    ];
    for (const cause of causes) {
      setRateLimitStore(store = new RecordingStore());
      const { w, app } = onWorld();
      const [path, body] = cause(w);
      const start = w.monotonicNow();
      const response = await request(app).post(path).set('X-Correlation-ID', CORRELATION).set('Origin', ORIGIN).send(body as object);
      const { date: _date, ...headers } = response.headers;
      answers.push({ status: response.status, body: response.body, headers, elapsed: w.monotonicNow() - start });
    }
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual({ error: 'not_found' });
      expect(answer.elapsed).toBeGreaterThanOrEqual(2000);
      expect(answer.headers).toEqual(answers[0]!.headers);
    }
    expect(answers[0]!.headers['cache-control']).toBe('no-store');
    expect(answers[0]!.headers['x-correlation-id']).toBe(CORRELATION);
    expect(answers[0]!.headers['retry-after']).toBeUndefined();
  });
});

describe('on through the production readers (process.env)', () => {
  it('the boundary admits the request and the router reads the service-role client', async () => {
    stubEnv({ ...PUBLIC_ON, WORKER_CONTEXT_SECRET: 'app-' + 'w'.repeat(40) });
    const w = createR1MeetPublicBookingWorld();
    mocks.current = w.client;
    const app = appWith();
    const notice = await request(app).get('/api/r1/book/consent-template');
    expect(notice.status).toBe(200);
    expect(notice.body).toMatchObject({ version: w.template.version, locale: 'en-IN' });
    const grid = await request(app).get('/api/r1/book/slots');
    expect(grid.status).toBe(200);
    expect(grid.body.timezone).toBe('Asia/Kolkata');
    // A strict body is still refused before any read, with no bearer token needed.
    mocks.calls.length = 0;
    const refused = await request(app).post('/api/r1/book').send({ request_id: 'x' });
    expect(refused.status).toBe(400); expect(refused.body).toEqual({ error: 'invalid_request' });
    expect(mocks.calls).toEqual([]);
    expect(getUser).not.toHaveBeenCalled();
  });
});
