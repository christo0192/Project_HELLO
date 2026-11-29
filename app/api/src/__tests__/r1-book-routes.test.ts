/**
 * M035 S06 T5: the seven public booking routes (routes/r1-book.ts) on a bare Express app, with the
 * deterministic booking world (fake DB, Google, Recall, Ashby, clocks). What this suite proves:
 *  - exactly seven operations, by exact method and case-sensitive full path; near misses fall through;
 *  - the gate: disabled answers 503 booking_disabled before parsing or any port, at the boundary and
 *    again inside an isolated router, and a flag change applies to the next request;
 *  - the 4 KB local parser and its closed 400 invalid_request envelope;
 *  - each route delegates to its command with the right ports (the route is glue) and answers only
 *    the closed projections, always no-store;
 *  - client IP through getClientIp (IPv4-mapped normalised, forwarded headers never trusted here),
 *    an empty user agent as null, and the exception boundary that drops thrown text;
 *  - building the router, boundary and parser touches nothing.
 * Synthetic data only; the network tripwire stays at zero hits.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type Express, type Request } from 'express';
import request from 'supertest';
import { inspect } from 'node:util';

const mocks = vi.hoisted(() => ({ touched: [] as string[] }));
vi.mock('../lib/supabase.js', () => ({
  // The production singletons must never reach the real client in this suite.
  supabase: new Proxy({}, { get(_target, property) { mocks.touched.push(String(property)); throw new Error('supabase touched'); } }),
  RESUME_BUCKET: 'resumes_v2',
}));

import {
  createR1BookBodyParser,
  createR1BookBoundary,
  createR1BookRouter,
  isR1BookOperation,
  r1BookRouter,
  R1_BOOK_OPERATIONS,
  type R1BookRouterDeps,
} from '../routes/r1-book.js';
import { r1PublicError } from '../lib/r1/meet/public/http.js';
import { mintR1MeetGridToken, r1MeetThrottleDigest, verifyR1MeetGridToken } from '../lib/r1/meet/public/tokens.js';
import { R1_MEET_GRID_PATTERN, R1_MEET_READ_IP_LIMIT } from '../lib/r1/meet/public/tokens.js';
import { R1_PUBLIC_SLOTS_CACHE_MS } from '../lib/r1/meet/public/slots-service.js';
import { R1_PUBLIC_TEMPLATE_CACHE_MS } from '../lib/r1/meet/public/consent-template.js';
import { R1_LEGACY_MEET_CONSENT_RELEASE } from '../lib/r1/consent-releases.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach((f) => f()); });

const THROTTLE = 'r1_meet_public_throttle_hit';
const BOOK = '/api/r1/book';
const MANAGE = '/api/r1/book/manage';

function world() {
  const w = createR1MeetPublicBookingWorld();
  const guard = w.installNetworkTripwire();
  cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  let on = true;
  const bookingId = fixtureId();
  const config = vi.fn(() => (on ? w.publicConfig : null));
  const ashby = vi.fn(() => w.ashby);
  const recall = vi.fn(() => w.recall);
  const deps: R1BookRouterDeps = {
    db: w.client as never, config, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, log: w.log,
    source: w.source, ashby, google: w.google, recall, enqueue: w.enqueue, randomUuid: () => bookingId,
  };
  return { w, deps, config, ashby, recall, bookingId, off: () => { on = false; }, on: () => { on = true; } };
}
type World = ReturnType<typeof world>;

/** The app.ts order: boundary, (limiters, auth), local parser, global parser, router. */
function mount(deps: R1BookRouterDeps, options: { boundary?: boolean; parser?: boolean; before?: express.RequestHandler } = {}): Express {
  const app = express();
  if (options.before) app.use(options.before);
  if (options.boundary !== false) app.use(createR1BookBoundary(deps));
  if (options.parser !== false) app.use(createR1BookBodyParser());
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/r1', createR1BookRouter(deps));
  // A sentinel: anything the booking router does not serve lands here, never as a booking answer.
  app.use((_req, res) => { res.status(418).json({ fell_through: true }); });
  return app;
}

const disabled = { error: 'booking_disabled' };
const unavailable = { error: 'temporarily_unavailable' };

function expectNoPorts(h: World) {
  expect(h.w.db.calls).toEqual([]);
  expect(h.w.ashbyCalls).toEqual([]);
  expect(h.w.googleFake.calls).toEqual([]);
  expect(h.w.recallFake.calls).toEqual([]);
  expect(h.w.queue).toEqual([]);
  expect(h.ashby).not.toHaveBeenCalled();
  expect(h.recall).not.toHaveBeenCalled();
}

function send(app: Express, method: string, path: string, body?: unknown) {
  const call = method === 'GET' ? request(app).get(path) : request(app).post(path);
  return body === undefined ? call : call.send(body as object);
}

function validBodies(h: World, token = 'A'.repeat(43)) {
  const grid = mintR1MeetGridToken(h.w.now() - 3500, h.w.source)!;
  const consent = { template_version: h.w.template.version, consents: [...h.w.template.required_consents], in_india: true };
  return {
    [BOOK]: h.w.bookBody(),
    [MANAGE]: { token },
    [`${MANAGE}/move`]: { token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: grid },
    [`${MANAGE}/cancel`]: { token, withdraw_consent: false },
    [`${MANAGE}/consent`]: { token, consent },
  } as Record<string, unknown>;
}

describe('the seven operations, exactly', () => {
  it('lists the contract table and nothing else', () => {
    expect(R1_BOOK_OPERATIONS.map((op) => `${op.method} ${op.path}`)).toEqual([
      'GET /api/r1/book/consent-template',
      'GET /api/r1/book/slots',
      'POST /api/r1/book',
      'POST /api/r1/book/manage',
      'POST /api/r1/book/manage/move',
      'POST /api/r1/book/manage/cancel',
      'POST /api/r1/book/manage/consent',
    ]);
    for (const op of R1_BOOK_OPERATIONS) expect(isR1BookOperation(op.method, op.path)).toBe(true);
  });

  it('refuses every near miss: verb, HEAD, case, trailing slash, suffix, prefix', () => {
    for (const [method, path] of [
      ['HEAD', '/api/r1/book/slots'], ['HEAD', '/api/r1/book/consent-template'], ['GET', '/api/r1/book'],
      ['POST', '/api/r1/book/slots'], ['POST', '/api/r1/book/consent-template'], ['PUT', '/api/r1/book'],
      ['PATCH', '/api/r1/book/manage'], ['DELETE', '/api/r1/book/manage'], ['OPTIONS', '/api/r1/book'],
      ['GET', '/api/r1/book/manage'], ['post', '/api/r1/book'], ['POST', '/api/r1/BOOK'], ['GET', '/API/R1/BOOK/SLOTS'],
      ['POST', '/api/r1/book/'], ['GET', '/api/r1/book/slots/'], ['POST', '/api/r1/book/manage/'],
      ['POST', '/api/r1/book/manage/move/extra'], ['POST', '/api/r1/booking'], ['POST', '/api/r1/book/manage/moves'],
      ['GET', '/api/r1/book/slots.json'], ['POST', '/api/r1'], ['POST', '/r1/book'], ['POST', '/book'],
      ['POST', '/api//r1/book'], ['POST', '/api/r1/book%2Fmanage'], ['POST', '/api/internal/r1/book'],
    ] as const) {
      expect(isR1BookOperation(method, path), `${method} ${path}`).toBe(false);
    }
    expect(isR1BookOperation(undefined, BOOK)).toBe(false);
    expect(isR1BookOperation('POST', null)).toBe(false);
  });

  it('the router mounts exactly the seven routes (the documented set T6 pins)', () => {
    const mounted = (r1BookRouter as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    }).stack
      .filter((layer) => layer.route)
      .flatMap((layer) => Object.keys(layer.route!.methods).map((m) => `${m.toUpperCase()} /api/r1${layer.route!.path}`))
      .sort();
    expect(mounted).toEqual(R1_BOOK_OPERATIONS.map((op) => `${op.method} ${op.path}`).sort());
  });

  it('near misses fall through the boundary, the parser and the router untouched', async () => {
    const h = world();
    const app = mount(h.deps);
    for (const [method, path] of [
      ['post', '/api/r1/book/'], ['get', '/api/r1/book/slots/'], ['post', '/api/r1/BOOK'], ['head', '/api/r1/book/slots'],
      ['put', '/api/r1/book'], ['get', '/api/r1/book'], ['post', '/api/r1/book/manage/move/extra'], ['post', '/api/r1/booking'],
    ] as const) {
      const response = await (request(app) as any)[method](path).set('Content-Type', 'application/json').send(method === 'head' || method === 'get' ? undefined : '{"x":');
      // The malformed body reached the global parser (400 with its own message) or the sentinel 418: never a booking answer.
      expect([400, 418], `${method} ${path}`).toContain(response.status);
      expect(response.body?.error === 'invalid_request' || response.body?.error === 'booking_disabled', `${method} ${path}`).toBe(false);
      expect(response.headers['cache-control'], `${method} ${path}`).toBeUndefined();
    }
    expect(h.config).not.toHaveBeenCalled();
    expectNoPorts(h);
  });
});

describe('the gate: booking_disabled before anything is read', () => {
  it('construction and import read nothing and build no port', () => {
    const h = world();
    createR1BookBoundary(h.deps); createR1BookRouter(h.deps); createR1BookBodyParser();
    expect(h.config).not.toHaveBeenCalled(); expectNoPorts(h);
    // The module-level production instances were built at import against the tripwire client.
    expect(mocks.touched).toEqual([]);
  });

  it.each(R1_BOOK_OPERATIONS.map((op) => [op.method, op.path] as const))('%s %s answers 503 booking_disabled with no read', async (method, path) => {
    const h = world(); h.off(); delete h.w.source['WORKER_CONTEXT_SECRET'];
    const app = mount(h.deps);
    for (const body of [undefined, '{"broken":', `{"token":"${'x'.repeat(5000)}"}`, '[]']) {
      const call = method === 'GET' ? request(app).get(path) : request(app).post(path);
      const response = body === undefined ? await call : await call.set('Content-Type', 'application/json').send(body);
      expect(response.status, String(body)).toBe(503);
      expect(response.body).toEqual(disabled);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['retry-after']).toBeUndefined();
    }
    expectNoPorts(h);
  });

  it('an isolated router (no boundary, no parser) gates again before any read', async () => {
    const h = world(); h.off();
    const app = mount(h.deps, { boundary: false, parser: false });
    for (const op of R1_BOOK_OPERATIONS) {
      const response = await send(app, op.method, op.path, op.method === 'POST' ? validBodies(h)[op.path] : undefined);
      expect(response.status, op.path).toBe(503); expect(response.body).toEqual(disabled);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expectNoPorts(h);
  });

  it('a flag change applies to the very next request, with no restart', async () => {
    const h = world(); const app = mount(h.deps);
    expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
    h.off();
    const before = h.w.db.calls.length;
    expect((await request(app).get('/api/r1/book/slots')).body).toEqual(disabled);
    expect(h.w.db.calls.length).toBe(before);
    h.on();
    expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
  });

  it('a flag turned off mid-request stops the command before Google or the commit', async () => {
    const h = world(); let reads = 0;
    // On for the boundary, the router gate and the command's first checks, then off.
    const deps = { ...h.deps, config: () => (++reads <= 4 ? h.w.publicConfig : null) };
    const response = await request(mount(deps)).post(BOOK).send(h.w.bookBody());
    expect([503]).toContain(response.status);
    expect(h.w.googleFake.calls).toEqual([]);
    expect(h.w.db.tables.r1_meet_bookings).toEqual([]);
  });
});

describe('the 4 KB local parser', () => {
  const big = (h: World, bytes: number, name = 'Typed Visitor Marker') => {
    const json = JSON.stringify({ ...h.w.bookBody(), name });
    return json + ' '.repeat(bytes - Buffer.byteLength(json));
  };

  it.each([
    ['malformed JSON', '{"request_id":', 'application/json'],
    ['a JSON primitive', '"text"', 'application/json'],
    ['an array', '[]', 'application/json'],
    ['a non-JSON content type', 'request_id=1', 'application/x-www-form-urlencoded'],
    ['plain text', 'hello', 'text/plain'],
    ['an unsupported charset', '{}', 'application/json; charset=latin1'],
  ])('%s answers 400 invalid_request, no-store, nothing reflected', async (_label, body, type) => {
    const h = world(); const app = mount(h.deps);
    for (const path of [BOOK, MANAGE, `${MANAGE}/move`, `${MANAGE}/cancel`, `${MANAGE}/consent`]) {
      const response = await request(app).post(path).set('Content-Type', type).send(body);
      expect(response.status, path).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_request' });
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(h.w.db.calls).toEqual([]); expect(h.ashby).not.toHaveBeenCalled();
  });

  it('an unsupported content encoding answers 400 invalid_request', async () => {
    const h = world();
    const response = await request(mount(h.deps)).post(BOOK).set('Content-Type', 'application/json')
      .set('Content-Encoding', 'x-unknown').send(JSON.stringify(h.w.bookBody()));
    expect(response.status).toBe(400); expect(response.body).toEqual({ error: 'invalid_request' });
    expect(h.w.db.calls).toEqual([]);
  });

  it('exactly 4096 bytes is read; 4097 bytes, and multi-byte UTF-8 past 4096 bytes, are refused', async () => {
    const h = world(); const app = mount(h.deps);
    const ok = await request(app).post(BOOK).set('Content-Type', 'application/json').send(big(h, 4096));
    expect(ok.status).toBe(201);
    for (const body of [big(h, 4097), big(h, 4100, 'é'.repeat(100))]) {
      expect(body.length).toBeLessThan(4097 + 1);
      const response = await request(app).post(BOOK).set('Content-Type', 'application/json').send(body);
      expect(response.status).toBe(400); expect(response.body).toEqual({ error: 'invalid_request' });
    }
    expect(Buffer.byteLength(big(h, 4100, 'é'.repeat(100)))).toBeGreaterThan(4096);
    expect(big(h, 4100, 'é'.repeat(100)).length).toBeLessThan(4096);
  });

  it('a strict body with an unknown key, at any depth, answers 400 with no read', async () => {
    const h = world(); const app = mount(h.deps);
    const body = h.w.bookBody() as Record<string, any>;
    for (const value of [{ ...body, extra: h.w.typed.email }, { ...body, consent: { ...body.consent, extra: true } }]) {
      const response = await request(app).post(BOOK).send(value);
      expect(response.status).toBe(400); expect(response.body).toEqual({ error: 'invalid_request' });
      expect(inspect(response.body)).not.toContain(h.w.typed.email);
    }
    expect(h.w.db.calls).toEqual([]);
  });
});

describe('GET consent-template and GET slots', () => {
  it('the notice: the S07 shape, en-IN, item labels, no template id', async () => {
    const h = world();
    const response = await request(mount(h.deps)).get('/api/r1/book/consent-template?token=ignored');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(Object.keys(response.body).sort()).toEqual(['body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version']);
    expect(response.body).toMatchObject({ version: h.w.template.version, locale: 'en-IN', title: h.w.template.title,
      body_md: h.w.template.body_md, required_consents: h.w.template.required_consents });
    expect(response.body.consent_items.map((item: { type: string }) => item.type)).toEqual(h.w.template.required_consents);
    expect(inspect(response.body)).not.toContain(h.w.template.id);
  });

  it('M035 S10: the recording label follows the notice release (the Meet wording only under a Meet release)', async () => {
    const keys = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'];
    const plain = world();
    for (const row of plain.w.db.tables.interview_round_consent_templates) row.required_consents = keys;
    const label = (body: any): string =>
      body.consent_items.find((item: { type: string }) => item.type === 'video_audio_recording').label;
    const before = await request(mount(plain.deps)).get('/api/r1/book/consent-template');
    expect(label(before.body)).toMatch(/camera video and voice/);
    const meet = world();
    for (const row of meet.w.db.tables.interview_round_consent_templates) {
      row.version = R1_LEGACY_MEET_CONSENT_RELEASE;
      row.required_consents = keys;
    }
    const after = await request(mount(meet.deps)).get('/api/r1/book/consent-template');
    expect(after.status).toBe(200);
    expect(after.body.version).toBe(R1_LEGACY_MEET_CONSENT_RELEASE);
    expect(label(after.body)).toBe(
      'I agree to my voice, and my camera video on the interview web page, being recorded for review by the hiring team.',
    );
  });

  it.each(['missing', 'newer in another locale', 'driver error'])('the notice %s answers 503 temporarily_unavailable', async (mode) => {
    const h = world();
    const templates = h.w.db.tables.interview_round_consent_templates;
    if (mode === 'missing') templates.length = 0;
    if (mode === 'newer in another locale') templates.push({ ...templates[0]!, id: fixtureId(), locale: 'hi-IN', version: '2030-02' });
    const app = mount(mode === 'driver error' ? { ...h.deps, db: { from: () => { throw new Error(`driver ${h.w.typed.email}`); } } as never } : h.deps);
    const response = await request(app).get('/api/r1/book/consent-template');
    expect(response.status).toBe(503); expect(response.body).toEqual(unavailable);
    expect(response.headers['retry-after']).toBe('60'); expect(response.headers['cache-control']).toBe('no-store');
    expect(inspect([response.body, h.w.logs])).not.toContain(h.w.typed.email);
  });

  it('the grid: the S07 shape, a fresh token, no seats, reasons or day counts', async () => {
    const h = world(); const app = mount(h.deps);
    const first = await request(app).get('/api/r1/book/slots');
    expect(first.status).toBe(200); expect(first.headers['cache-control']).toBe('no-store');
    expect(Object.keys(first.body)).toEqual(['timezone', 'slot_minutes', 'generated_at', 'grid_token', 'fully_booked', 'days']);
    expect(first.body).toMatchObject({ timezone: 'Asia/Kolkata', slot_minutes: h.w.publicConfig.slot.slotMinutes, fully_booked: false });
    expect(first.body.generated_at).toBe(new Date(h.w.now()).toISOString());
    expect(first.body.grid_token).toMatch(R1_MEET_GRID_PATTERN);
    expect(first.body.grid_token.split('.')[1]).toBe(String(h.w.now()));
    expect(first.body.days.length).toBeGreaterThan(0);
    for (const day of first.body.days) {
      expect(Object.keys(day)).toEqual(['date', 'slots']);
      for (const slot of day.slots) expect(Object.keys(slot)).toEqual(['start_at', 'end_at', 'available']);
    }
    // Too young to book with at once (3 s floor), then accepted: the token is authentic and fresh.
    expect(verifyR1MeetGridToken(first.body.grid_token, h.w.now(), h.w.source)).toBe('not_found');
    h.w.advance(3000);
    expect(verifyR1MeetGridToken(first.body.grid_token, h.w.now(), h.w.source)).toBe('ok');
    const second = await request(app).get('/api/r1/book/slots');
    expect(second.body.grid_token).not.toBe(first.body.grid_token);
    expect(second.body.grid_token.split('.')[1]).toBe(String(h.w.now()));
    // Keys and values other than the token's MAC (which is random-looking text).
    expect(JSON.stringify({ ...first.body, grid_token: '' })).not.toMatch(/seat|reason|capacity|count|limit/i);
  });

  it('no admits: 200 fully_booked; disabled or paused settings: 503 temporarily_unavailable', async () => {
    const h = world(); const app = mount(h.deps);
    h.w.db.settings.admits = false;
    const full = await request(app).get('/api/r1/book/slots');
    expect(full.status).toBe(200); expect(full.body.fully_booked).toBe(true);
    // Each change is seen once the cached grid has expired (failures are never cached).
    h.w.db.settings.admits = true; h.w.db.settings.enabled = false; h.w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    expect((await request(app).get('/api/r1/book/slots')).body).toEqual(unavailable);
    h.w.db.settings.enabled = true; h.w.db.settings.paused = true;
    const paused = await request(app).get('/api/r1/book/slots');
    expect(paused.status).toBe(503); expect(paused.body).toEqual(unavailable); expect(paused.headers['retry-after']).toBe('60');
  });

  it('S06-DRK-2: a burst of grid GETs costs one read-bucket hit and one capacity read; a fresh token each time', async () => {
    const h = world(); const app = mount(h.deps);
    const tokens = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const response = await request(app).get('/api/r1/book/slots');
      expect(response.status).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
      tokens.add(response.body.grid_token); h.w.advance(150);
    }
    expect(tokens.size).toBe(25);
    expect(h.w.db.calls.map((c) => c.name)).toEqual([THROTTLE, 'r1_meet_public_capacity']);
    expect(h.w.db.calls[0]!.args).toMatchObject({ p_keys: [r1MeetThrottleDigest('read_ip', '127.0.0.1', h.w.source)], p_limits: [R1_MEET_READ_IP_LIMIT] });
    // Expired: the next request reads again (and spends the bucket again).
    h.w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    await request(app).get('/api/r1/book/slots');
    expect(h.w.db.calls.map((c) => c.name)).toEqual([THROTTLE, 'r1_meet_public_capacity', THROTTLE, 'r1_meet_public_capacity']);
  });

  it('S06-DRK-2: the notice is cached for 30 s, one load for a burst, and the cache is per router', async () => {
    const h = world(); const app = mount(h.deps);
    const answers = await Promise.all(Array.from({ length: 5 }, () => request(app).get('/api/r1/book/consent-template')));
    for (const answer of answers) expect(answer.body.version).toBe(h.w.template.version);
    const reads = () => h.w.db.calls.filter((c) => c.name === 'interview_round_consent_templates').length;
    const first = reads(); expect(first).toBe(2);
    // Only misses spend the read bucket (concurrent misses each spend it, then share one load).
    const spent = h.w.db.calls.filter((c) => c.name === THROTTLE).length;
    expect(spent).toBeGreaterThanOrEqual(1); expect(spent).toBeLessThanOrEqual(5);
    h.w.advance(R1_PUBLIC_TEMPLATE_CACHE_MS - 1);
    await request(app).get('/api/r1/book/consent-template'); expect(reads()).toBe(first);
    h.w.advance(1);
    await request(app).get('/api/r1/book/consent-template'); expect(reads()).toBe(first + 2);
    // Another router instance has its own cache.
    await request(mount(h.deps)).get('/api/r1/book/consent-template'); expect(reads()).toBe(first + 4);
  });

  it('S06-DRK-2: over the per-IP read bucket a cache miss is 503 and reads nothing; a hit still answers', async () => {
    const h = world();
    let ip = '192.0.2.10';
    const app = mount(h.deps, { before: (req, _res, next) => { Object.defineProperty(req, 'ip', { value: ip }); next(); } });
    for (let i = 0; i < R1_MEET_READ_IP_LIMIT; i++) {
      expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
      h.w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    }
    const capacity = () => h.w.db.calls.filter((c) => c.name === 'r1_meet_public_capacity').length;
    expect(capacity()).toBe(R1_MEET_READ_IP_LIMIT);
    const over = await request(app).get('/api/r1/book/slots');
    expect(over.status).toBe(503); expect(over.body).toEqual(unavailable); expect(over.headers['retry-after']).toBe('60');
    expect(capacity()).toBe(R1_MEET_READ_IP_LIMIT);
    // The notice shares the bucket.
    expect((await request(app).get('/api/r1/book/consent-template')).body).toEqual(unavailable);
    // Another client's miss refreshes the grid; the over-limit client is then served from the cache.
    ip = '192.0.2.20';
    expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
    ip = '192.0.2.10';
    const throttles = h.w.db.calls.filter((c) => c.name === THROTTLE).length;
    expect((await request(app).get('/api/r1/book/slots')).status).toBe(200);
    expect(h.w.db.calls.filter((c) => c.name === THROTTLE)).toHaveLength(throttles);
    expect(capacity()).toBe(R1_MEET_READ_IP_LIMIT + 1);
  });

  it('S06-DRK-2: a booking this router answers clears the cached grid, so the next GET is fresh', async () => {
    const h = world(); const app = mount(h.deps);
    const before = await request(app).get('/api/r1/book/slots');
    const free = (body: any) => body.days.flatMap((d: any) => d.slots).find((slot: any) => slot.start_at === '2030-01-01T06:00:00.000Z')?.available;
    expect(free(before.body)).toBe(true);
    // Fill the slot (seats 2, one booked by the POST, one by someone else elsewhere).
    h.w.db.seedPublicBooking({ id: fixtureId(), round_id: fixtureId(), candidate_id: h.w.db.seedCandidate({ id: fixtureId() }).id,
      start_at: '2030-01-01T06:00:00.000Z', end_at: '2030-01-01T06:45:00.000Z' });
    expect(free((await request(app).get('/api/r1/book/slots')).body)).toBe(true);
    expect((await request(app).post(BOOK).send(h.w.bookBody())).status).toBe(201);
    expect(free((await request(app).get('/api/r1/book/slots')).body)).toBe(false);
  });

  it('a missing HMAC key answers 503 before the database; a driver error drops its text', async () => {
    const h = world(); const app = mount(h.deps);
    delete h.w.source['WORKER_CONTEXT_SECRET'];
    expect((await request(app).get('/api/r1/book/slots')).body).toEqual(unavailable);
    expect(h.w.db.calls).toEqual([]);
    h.w.source['WORKER_CONTEXT_SECRET'] = 'world-' + 'w'.repeat(40);
    h.w.scriptRpc('r1_meet_public_capacity', { data: null, error: { code: '08006', message: `<script>${h.w.typed.email}</script>` } });
    const response = await request(app).get('/api/r1/book/slots');
    expect(response.status).toBe(503); expect(response.body).toEqual(unavailable);
    expect(inspect([response.body, response.headers, h.w.logs])).not.toMatch(/script|typed-visitor/);
  });
});

describe('POST /api/r1/book through the router', () => {
  it('books once, replays the same 201, and leaks nothing', async () => {
    const h = world(); const app = mount(h.deps);
    const body = h.w.bookBody();
    const first = await request(app).post(BOOK).set('User-Agent', 'world-browser').send(body);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ status: 'booked', start_at: body.slot_start, end_at: '2030-01-01T06:45:00.000Z' });
    expect(first.headers['cache-control']).toBe('no-store');
    const replay = await request(app).post(BOOK).set('User-Agent', 'world-browser').send(body);
    expect(replay.status).toBe(201); expect(replay.body).toEqual(first.body);
    expect(h.w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(h.w.db.tables.r1_meet_bookings[0]!.id).toBe(h.bookingId);
    expect(h.ashby).toHaveBeenCalledTimes(1);
    const text = inspect([first.body, first.headers, h.w.logs, h.w.db.tables.r1_meet_bookings, h.w.db.tables.interview_round_consents,
      h.w.db.tables.job_queue, h.w.googleFake.calls], { depth: null });
    for (const marker of Object.values(h.w.typed)) expect(text).not.toContain(marker);
    expect(inspect(first.body)).not.toContain(h.w.onFile.email);
    for (const call of h.w.googleFake.calls.filter((c) => c.method === 'POST')) expect(call.body).not.toHaveProperty('attendees');
    expect(h.w.recallFake.calls).toEqual([]); expect(h.recall).not.toHaveBeenCalled();
  });

  it('an empty user agent is recorded as null, a long one at 256 characters (the consent proof bounds)', async () => {
    for (const [agent, stored] of [['', null], ['u'.repeat(300), 'u'.repeat(256)]] as const) {
      const h = world();
      const response = await request(mount(h.deps)).post(BOOK).set('User-Agent', agent).send(h.w.bookBody());
      expect(response.status, agent.slice(0, 5)).toBe(201);
      expect(h.w.db.tables.interview_round_consents[0]!.proof.user_agent).toBe(stored);
    }
  });

  it('the IP bucket is getClientIp: IPv4-mapped normalised, forwarded headers never trusted', async () => {
    const h = world();
    const as = (ip: string): express.RequestHandler => (req, _res, next) => {
      Object.defineProperty(req, 'ip', { value: ip, configurable: true }); next();
    };
    const ipKey = (ip: string) => r1MeetThrottleDigest('ip', ip, h.w.source)!;
    const keysOf = () => h.w.db.calls.filter((c) => c.name === THROTTLE).map((c) => c.args!.p_keys as string[]);
    await request(mount(h.deps, { before: as('::ffff:192.0.2.7') })).post(BOOK).send(h.w.bookBody());
    expect(keysOf()[0]).toContain(ipKey('192.0.2.7'));
    expect(h.w.db.tables.interview_round_consents[0]!.proof.ip_prefix).toBe('192.0.2.0/24');
    h.w.db.calls.length = 0;
    // No trust proxy on this app: the socket address, whatever the headers claim.
    await request(mount(h.deps)).post(BOOK).set('X-Forwarded-For', '203.0.113.9').set('Fly-Client-IP', '198.51.100.4')
      .set('X-Real-IP', '198.51.100.5').send(h.w.bookBody());
    const keys = keysOf()[0]!;
    expect(keys).toContain(ipKey('127.0.0.1'));
    for (const forged of ['203.0.113.9', '198.51.100.4', '198.51.100.5']) expect(keys).not.toContain(ipKey(forged));
  });

  it('a missing Ashby key answers 503 at the Ashby step, never earlier', async () => {
    const h = world();
    // A full slot still answers first: the Ashby port is not reached.
    const app = mount({ ...h.deps, ashby: () => null });
    h.w.db.settings.admits = false;
    expect((await request(app).post(BOOK).send(h.w.bookBody())).body).toEqual({ error: 'slot_unavailable' });
    h.w.db.settings.admits = true;
    const response = await request(app).post(BOOK).send(h.w.bookBody());
    expect(response.status).toBe(503); expect(response.body).toEqual(unavailable);
    expect(h.w.logs.map((l) => l.meta.error_category)).toContain('r1_meet_public_ashby_unavailable');
    expect(h.w.db.tables.r1_meet_bookings).toEqual([]); expect(h.w.googleFake.calls).toEqual([]);
    // A port that throws while being built is the same as no key.
    const throwing = mount({ ...h.deps, ashby: () => { throw new Error(h.w.typed.email); } });
    const again = await request(throwing).post(BOOK).send(h.w.bookBody());
    expect(again.body).toEqual(unavailable); expect(inspect(h.w.logs)).not.toContain(h.w.typed.email);
  });

  it('a honeypot refusal is the floored not_found, with the request start the boundary recorded', async () => {
    const h = world(); const app = mount(h.deps);
    const response = await request(app).post(BOOK).send({ ...h.w.bookBody(), website: 'filled' });
    expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'not_found' });
    expect(response.headers['cache-control']).toBe('no-store');
    // Nothing else advanced the world clock, so the floor slept the whole 2000 ms from the boundary.
    expect(h.w.sleeps).toEqual([2000]);
    expect(h.w.db.calls).toEqual([]);
  });

  it('the exception boundary answers the closed 503 and logs one closed line, never the thrown text', async () => {
    const h = world();
    const hostile: express.RequestHandler = (req: Request, _res, next) => {
      Object.defineProperty(req, 'ip', { get() { throw new Error(`hostile ${h.w.typed.email}`); }, configurable: true }); next();
    };
    const response = await request(mount(h.deps, { before: hostile })).post(BOOK).send(h.w.bookBody());
    expect(response.status).toBe(503); expect(response.body).toEqual(unavailable);
    expect(response.headers['retry-after']).toBe('60'); expect(response.headers['cache-control']).toBe('no-store');
    expect(h.w.logs).toEqual([{ level: 'error', meta: { error_category: 'r1_meet_public_setup_error', error_type: 'route_unexpected' } }]);
    expect(inspect([response.body, response.headers, h.w.logs])).not.toContain(h.w.typed.email);
  });
});

describe('the manage routes through the router', () => {
  it('read, cancel and consent answer their closed projections; an unknown token is the floored not_found', async () => {
    const h = world(); const b = await h.w.seedManaged(); const app = mount(h.deps);
    const read = await request(app).post(MANAGE).send({ token: b.token });
    expect(read.status).toBe(200); expect(read.headers['cache-control']).toBe('no-store');
    expect(Object.keys(read.body)).toEqual(['state', 'start_at', 'end_at', 'can_move', 'can_cancel', 'moves_left', 'consent_current']);
    const consent = { template_version: h.w.template.version, consents: [...h.w.template.required_consents], in_india: true };
    const consented = await request(app).post(`${MANAGE}/consent`).set('User-Agent', '').send({ token: b.token, consent });
    expect(consented.status).toBe(200); expect(consented.body).toEqual({ status: 'consented' });
    const cancelled = await request(app).post(`${MANAGE}/cancel`).send({ token: b.token, withdraw_consent: false });
    expect(cancelled.status).toBe(200); expect(cancelled.body).toEqual({ status: 'cancelled' });
    h.w.sleeps.length = 0;
    const unknown = await request(app).post(MANAGE).send({ token: 'B'.repeat(43) });
    expect(unknown.status).toBe(404); expect(unknown.body).toEqual({ error: 'not_found' });
    expect(h.w.sleeps.reduce((a, n) => a + n, 0)).toBeGreaterThan(0);
    const malformed = await request(app).post(MANAGE).send({ token: h.w.typed.email });
    expect(malformed.status).toBe(400); expect(malformed.body).toEqual({ error: 'invalid_request' });
    // Only the move builds the Recall port.
    expect(h.recall).not.toHaveBeenCalled();
    const text = inspect([read.body, consented.body, cancelled.body, h.w.logs], { depth: null });
    for (const marker of [b.token, b.digest, b.input.meetUrl, h.w.onFile.email]) expect(text).not.toContain(marker);
  });

  it('move with a held bot uses the release-only Recall port and the queue the route passes', async () => {
    const h = world(); const b = await h.w.seedManaged(true); const app = mount(h.deps);
    const response = await request(app).post(`${MANAGE}/move`).send(validBodies(h, b.token)[`${MANAGE}/move`] as object);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'moved', start_at: '2030-01-01T06:30:00.000Z', end_at: '2030-01-01T07:15:00.000Z' });
    expect(h.recall).toHaveBeenCalledTimes(1);
    expect(h.w.recallFake.calls.map((c) => c.method)).toEqual(['GET', 'DELETE']);
    expect(h.w.db.booking(b.input.bookingId)!.start_at).toBe('2030-01-01T06:30:00.000Z');
  });

  it('move with a held bot and no Recall port answers 503 before any release', async () => {
    const h = world(); const b = await h.w.seedManaged(true);
    const response = await request(mount({ ...h.deps, recall: () => null })).post(`${MANAGE}/move`)
      .send(validBodies(h, b.token)[`${MANAGE}/move`] as object);
    expect(response.status).toBe(503); expect(response.body).toEqual(unavailable);
    expect(h.w.recallFake.calls).toEqual([]);
    expect(h.w.db.booking(b.input.bookingId)!.start_at).toBe(b.input.startAt);
  });
});
