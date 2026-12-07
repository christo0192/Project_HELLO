/**
 * M035 S06 T6: the seven public booking routes' REAL responses, held against openapi.yaml.
 *
 * S07's pages parse these bodies strictly and fail closed, and every documented schema is
 * `additionalProperties: false`, so a field a command adds (or the spec drops) breaks the booking
 * page while each side's own suite stays green. This suite drives the real application (createApp,
 * the booking ports injected through `r1BookDeps` on the deterministic booking world: fake DB, Ashby,
 * Google, Recall and clocks) into every response the spec documents for each route and checks:
 *
 *   1. every status a route answers is documented for it, and every documented status is produced;
 *   2. the documented body schema accepts the real body (the shared validator: required keys, types,
 *      enums, formats, closed objects; plus the bounds it does not read: pattern, length, item count,
 *      uniqueness, minimum and maximum);
 *   3. every machine word a route answers is named in its own path block, and every word its blocks
 *      document is produced here;
 *   4. the documented headers: `Cache-Control: no-store` on every answer, `Retry-After: 60` on every
 *      temporarily_unavailable and never on booking_disabled, an integer Retry-After on the 429;
 *   5. every word the booking sources can answer is named in the spec, and the strict request schemas
 *      of the code and of the spec agree on keys and bounds.
 *
 * It uses the validator shared with contract-openapi.test.ts (support/openapi-schema.ts). Synthetic
 * data only; the network tripwire stays at zero hits. Credential-shaped strings are built at run time.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { z } from 'zod';

const mocks = vi.hoisted(() => ({ touched: [] as string[] }));
vi.mock('../lib/supabase.js', () => ({
  // The booking ports come from the world: the production client must never be reached here.
  supabase: {
    from: (table: string) => { mocks.touched.push(`from:${table}`); throw new Error('r1-book-openapi: database touched'); },
    rpc: (fn: string) => { mocks.touched.push(`rpc:${fn}`); throw new Error('r1-book-openapi: database touched'); },
    storage: { from: () => { mocks.touched.push('storage'); throw new Error('r1-book-openapi: storage touched'); } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

process.env.RATE_LIMIT_IP = '100000';
process.env.RATE_LIMIT_DEFAULT = '100000';

import { createApp } from '../app.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import {
  r1PublicBookSchema,
  r1PublicCancelSchema,
  r1PublicManageSchema,
  r1PublicMoveSchema,
  r1PublicReconsentSchema,
} from '../lib/r1/meet/public/schemas.js';
import { mintR1MeetGridToken } from '../lib/r1/meet/public/tokens.js';
import { R1_PUBLIC_SLOTS_CACHE_MS } from '../lib/r1/meet/public/slots-service.js';
import { R1_PUBLIC_TEMPLATE_CACHE_MS } from '../lib/r1/meet/public/consent-template.js';
import type { R1BookRouterDeps } from '../routes/r1-book.js';
import { parseYamlDocument, validateSchema, type YMap, type YValue } from './support/openapi-schema.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEC_TEXT = readFileSync(path.resolve(here, '../../openapi/openapi.yaml'), 'utf8').replace(/\r\n/g, '\n');
const SPEC = parseYamlDocument(SPEC_TEXT);
const read = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8');

const ROUTES = {
  '/api/r1/book/consent-template': 'get',
  '/api/r1/book/slots': 'get',
  '/api/r1/book': 'post',
  '/api/r1/book/manage': 'post',
  '/api/r1/book/manage/move': 'post',
  '/api/r1/book/manage/cancel': 'post',
  '/api/r1/book/manage/consent': 'post',
} as const;
type Route = keyof typeof ROUTES;
const ALL = Object.keys(ROUTES) as Route[];

function operation(route: Route): YMap {
  return ((SPEC.paths as YMap)[route] as YMap)[ROUTES[route]] as YMap;
}
function responses(route: Route): YMap {
  return operation(route).responses as YMap;
}
function documentedStatuses(route: Route): string[] {
  return Object.keys(responses(route));
}
function bodySchema(route: Route, status: number): YMap | undefined {
  const content = (responses(route)[String(status)] as YMap | undefined)?.content as YMap | undefined;
  return (content?.['application/json'] as YMap | undefined)?.schema as YMap | undefined;
}
/** The spec text of one path: from its header line to the next path or section comment. */
function sectionFor(route: Route): string {
  const start = SPEC_TEXT.indexOf(`\n  ${route}:\n`);
  expect(start, `${route} is documented`).toBeGreaterThan(-1);
  const rest = SPEC_TEXT.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}\/|\n {2}#/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}
/** Every machine word a route's documented responses can carry (string error enums, plus 429's type). */
function documentedWords(route: Route): string[] {
  const words = new Set<string>();
  for (const response of Object.values(responses(route)) as YMap[]) {
    const schema = ((response.content as YMap | undefined)?.['application/json'] as YMap | undefined)?.schema as YMap | undefined;
    const error = (schema?.properties as YMap | undefined)?.error as YMap | undefined;
    if (error?.type === 'string') for (const word of error.enum as string[]) words.add(word);
    const type = ((error?.properties as YMap | undefined)?.type as YMap | undefined)?.enum as string[] | undefined;
    for (const word of type ?? []) words.add(word);
  }
  return [...words].sort();
}

/**
 * The bounds the shared validator does not read, for the inline schemas of these blocks (no $ref):
 * pattern, minLength, maxLength, minItems, maxItems, uniqueItems, minimum, maximum.
 */
function boundErrors(value: unknown, schema: YMap | undefined, where: string, errors: string[]): void {
  if (!schema || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) errors.push(`${where}: pattern ${schema.pattern}`);
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${where}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${where}: longer than ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${where}: below ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${where}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${where}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${where}: more than ${schema.maxItems} items`);
    if (schema.uniqueItems === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) errors.push(`${where}: repeated items`);
    value.forEach((item, index) => boundErrors(item, schema.items as YMap | undefined, `${where}[${index}]`, errors));
  } else if (typeof value === 'object') {
    for (const [key, sub] of Object.entries((schema.properties as YMap | undefined) ?? {})) {
      boundErrors((value as Record<string, unknown>)[key], sub as YMap, `${where}.${key}`, errors);
    }
  }
}

// ── The world, through the real application ───────────────────────────────────────────────────

const ORIGIN = 'http://localhost:5173';
/** An empty bucket that cannot refill during the test (its last refill lies in the future). */
const EXHAUSTED = () => ({ tokens: 0, lastRefill: Date.now() + 3_600_000 });
let store: MemoryRateLimitStore;
let fetchHits = 0;
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  store = new MemoryRateLimitStore();
  setRateLimitStore(store);
  fetchHits = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => { fetchHits++; throw new Error('r1-book-openapi: network forbidden'); }) as typeof fetch;
  restoreFetch = () => { globalThis.fetch = previous; };
  vi.stubEnv('TRUSTED_PROXY', '');
});
afterEach(() => {
  restoreFetch?.();
  vi.unstubAllEnvs();
  expect(fetchHits).toBe(0);
  expect(mocks.touched).toEqual([]);
});

function world() {
  const w = createR1MeetPublicBookingWorld();
  let on = true;
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => (on ? w.publicConfig : null), now: w.now, monotonicNow: w.monotonicNow,
    sleep: w.sleep, log: w.log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall,
    enqueue: w.enqueue, randomUuid: () => fixtureId(),
  };
  const app = createApp({
    nodeEnv: 'test',
    webOrigin: ORIGIN,
    authDeps: { getUser: (async () => ({ data: { user: null }, error: { message: 'no' } })) as never },
    auditSinkOverride: async () => undefined,
    r1BookDeps: deps,
  });
  const consent = () => ({ template_version: w.template.version, consents: [...w.template.required_consents], in_india: true });
  const grid = () => mintR1MeetGridToken(w.now() - 3500, w.source)!;
  return { w, app, consent, grid, off: () => { on = false; }, on: () => { on = true; } };
}
type World = ReturnType<typeof world>;

/** The statuses and words each route answered, and what the spec took exception to. */
let seen: Map<Route, Set<string>>;
let words: Map<Route, Set<string>>;
let problems: string[];
beforeEach(() => { seen = new Map(); words = new Map(); problems = []; });

/**
 * Send one request through the app, check the answer against the spec, and return it.
 * `expectedStatus` and `expectedWord` are asserted so a scenario that drifts into another state
 * fails loudly instead of silently validating the wrong response.
 */
async function hit(h: World, route: Route, body: unknown, expectedStatus: number, expectedWord?: string,
  raw?: { type: string; text: string }): Promise<request.Response> {
  const call = ROUTES[route] === 'get' ? request(h.app).get(route) : request(h.app).post(route);
  call.set('Origin', ORIGIN);
  const response = raw ? await call.set('Content-Type', raw.type).send(raw.text)
    : body === undefined ? await call : await call.send(body as object);
  expect(response.status, `${route} ${JSON.stringify(response.body)}`).toBe(expectedStatus);
  seen.set(route, (seen.get(route) ?? new Set()).add(String(response.status)));
  const where = `${route} ${response.status}`;

  if (!documentedStatuses(route).includes(String(response.status))) problems.push(`${where}: the spec does not document this status`);
  const schema = bodySchema(route, response.status);
  if (schema === undefined) problems.push(`${where}: no documented body`);
  for (const error of validateSchema(response.body, schema, SPEC)) problems.push(`${where}: ${error}`);
  const bounds: string[] = [];
  boundErrors(response.body, schema, '$', bounds);
  for (const error of bounds) problems.push(`${where}: ${error}`);

  // The word: a booking error string, or the shared 429 envelope's type.
  const error = (response.body as { error?: unknown }).error;
  const word = typeof error === 'string' ? error
    : error && typeof error === 'object' ? String((error as { type?: unknown }).type) : undefined;
  if (word !== undefined) {
    words.set(route, (words.get(route) ?? new Set()).add(word));
    if (!new RegExp(`\\b${word}\\b`).test(sectionFor(route))) problems.push(`${where}: ${word} is not named in this route's block`);
  }
  if (expectedWord !== undefined) expect(word, where).toBe(expectedWord);
  else expect(word, where).toBeUndefined();

  // The documented headers.
  const headers = (responses(route)[String(response.status)] as YMap).headers as YMap | undefined;
  if (!headers?.['Cache-Control']) problems.push(`${where}: Cache-Control is not documented`);
  if (response.headers['cache-control'] !== 'no-store') problems.push(`${where}: Cache-Control is ${response.headers['cache-control']}`);
  const retry = response.headers['retry-after'] as string | undefined;
  if (retry !== undefined && !headers?.['Retry-After']) problems.push(`${where}: an undocumented Retry-After`);
  if (word === 'temporarily_unavailable' && retry !== '60') problems.push(`${where}: Retry-After ${retry}, not 60`);
  if (word === 'booking_disabled' && retry !== undefined) problems.push(`${where}: booking_disabled carries Retry-After`);
  if (response.status === 429 && !/^[0-9]+$/.test(retry ?? '')) problems.push(`${where}: 429 without an integer Retry-After`);
  if (response.status !== 429 && word !== 'temporarily_unavailable' && retry !== undefined) problems.push(`${where}: Retry-After on ${word ?? 'success'}`);
  const retryEnum = ((headers?.['Retry-After'] as YMap | undefined)?.schema as YMap | undefined)?.enum as YValue[] | undefined;
  if (retry !== undefined && retryEnum && !retryEnum.map(String).includes(retry)) problems.push(`${where}: Retry-After ${retry} outside ${retryEnum}`);
  return response;
}

/** The test is over: nothing was wrong, every documented status and every documented word was produced. */
function finish(route: Route): void {
  expect(problems, route).toEqual([]);
  expect([...(seen.get(route) ?? [])].sort(), `${route}: every documented status is exercised, and no other`)
    .toEqual(documentedStatuses(route).sort());
  expect([...(words.get(route) ?? [])].sort(), `${route}: every documented word is exercised, and no other`)
    .toEqual(documentedWords(route));
}

/** The app's own /api/r1 per-IP limiter refuses before any booking read. */
async function limited(h: World, route: Route, body: unknown) {
  store.set('r1:127.0.0.1', EXHAUSTED());
  const calls = h.w.db.calls.length;
  const response = await hit(h, route, body, 429, 'rate_limit_exceeded');
  expect(h.w.db.calls.length).toBe(calls);
  setRateLimitStore(store = new MemoryRateLimitStore());
  return response;
}

/** A booking's runtime status as Recall's lifecycle would set it (the reason pairs the fake checks). */
function setStatus(h: World, bookingId: string, status: 'bot_joining' | 'in_call') {
  const row = h.w.db.booking(bookingId)!;
  row.status = status; row.reason = 'eligible'; row.recall_bot_id = row.recall_bot_id ?? fixtureId();
}

const MALFORMED = { type: 'application/json', text: '{"broken":' };

describe('the seven booking routes: real responses against openapi.yaml', () => {
  it('GET /api/r1/book/consent-template', async () => {
    const route = '/api/r1/book/consent-template';
    const h = world();
    const ok = await hit(h, route, undefined, 200);
    expect(Object.keys(ok.body).sort()).toEqual(['agreement', 'body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version']);
    await hit(h, route, undefined, 400, 'invalid_request', MALFORMED);
    await limited(h, route, undefined);
    h.w.db.tables.interview_round_consent_templates.length = 0;
    h.w.advance(R1_PUBLIC_TEMPLATE_CACHE_MS);
    await hit(h, route, undefined, 503, 'temporarily_unavailable');
    h.off();
    await hit(h, route, undefined, 503, 'booking_disabled');
    finish(route);
  });

  it('GET /api/r1/book/slots', async () => {
    const route = '/api/r1/book/slots';
    const h = world();
    const ok = await hit(h, route, undefined, 200);
    expect(ok.body.fully_booked).toBe(false);
    expect(ok.body.days.some((day: { slots: { available: boolean }[] }) => day.slots.some((slot) => slot.available))).toBe(true);
    // The router caches the grid for 5 s (S06-DRK-2): each change is seen once it has expired.
    h.w.db.settings.admits = false; h.w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    const full = await hit(h, route, undefined, 200);
    expect(full.body.fully_booked).toBe(true);
    h.w.db.settings.admits = true;
    await hit(h, route, undefined, 400, 'invalid_request', MALFORMED);
    await limited(h, route, undefined);
    h.w.db.settings.paused = true; h.w.advance(R1_PUBLIC_SLOTS_CACHE_MS);
    await hit(h, route, undefined, 503, 'temporarily_unavailable');
    h.off();
    await hit(h, route, undefined, 503, 'booking_disabled');
    finish(route);
  });

  it('POST /api/r1/book', async () => {
    const route = '/api/r1/book';
    const h = world();
    const body = h.w.bookBody();
    const booked = await hit(h, route, body, 201);
    expect(booked.body).toEqual({ status: 'booked', start_at: body.slot_start, end_at: '2030-01-01T06:45:00.000Z' });
    // The replay is the same documented 201, whatever the form says now.
    const replay = await hit(h, route, { ...body, name: 'Someone Else' }, 201);
    expect(replay.body).toEqual(booked.body);
    // A new request while booked: exactly {error}, no time.
    const again = await hit(h, route, { ...body, request_id: fixtureId() }, 409, 'already_booked');
    expect(again.body).toEqual({ error: 'already_booked' });
    await hit(h, route, { ...body, extra: true }, 400, 'invalid_request');
    await hit(h, route, undefined, 400, 'invalid_request', MALFORMED);
    await hit(h, route, { ...h.w.bookBody(), website: 'filled' }, 404, 'not_found');
    await limited(h, route, {});

    const stale = world();
    const refused = await hit(stale, route, { ...stale.w.bookBody(), consent: { ...stale.consent(), template_version: 'older' } }, 409, 'consent_stale');
    expect(refused.body).toEqual({ error: 'consent_stale', template_version: stale.w.template.version });
    stale.w.db.settings.admits = false;
    await hit(stale, route, stale.w.bookBody(), 409, 'slot_unavailable');
    stale.w.db.settings.admits = true;
    stale.w.scriptAshby('candidate.search', new Error('vendor down'));
    await hit(stale, route, stale.w.bookBody(), 503, 'temporarily_unavailable');
    stale.off();
    await hit(stale, route, stale.w.bookBody(), 503, 'booking_disabled');
    // Several bookable applications of one person (0151): the documented 409 choose_application.
    const two = world();
    const second = fixtureId();
    two.w.applications.set(second, { id: second, status: 'Active', candidate: { id: two.w.personId }, job: { id: 'world-job', title: 'Senior Sales Associate' } });
    (two.w.people.get(two.w.personId) as { applicationIds: string[] }).applicationIds.push(second);
    const choose = await hit(two, route, two.w.bookBody(), 409, 'choose_application');
    expect(Object.keys(choose.body as object).sort()).toEqual(['error', 'options']);
    // A commit whose outcome cannot be established: the 504 the page reads as uncertain.
    const lost = world();
    lost.w.scriptRpc('r1_meet_create_round_from_public', { data: null, error: { code: '08006', message: 'lost reply' } });
    await hit(lost, route, lost.w.bookBody(), 504, 'temporarily_unavailable');
    finish(route);
  });

  it('POST /api/r1/book/manage', async () => {
    const route = '/api/r1/book/manage';
    const h = world();
    const b = await h.w.seedManaged();
    const ok = await hit(h, route, { token: b.token }, 200);
    expect(ok.body).toMatchObject({ state: 'booked', can_move: true, can_cancel: true, moves_left: 3, consent_current: true });
    setStatus(h, b.input.bookingId, 'in_call');
    const live = await hit(h, route, { token: b.token }, 200);
    expect(live.body).toMatchObject({ state: 'in_progress', can_move: false, can_cancel: false });
    await hit(h, route, { token: 'short' }, 400, 'invalid_request');
    await hit(h, route, { token: 'E'.repeat(43) }, 404, 'not_found');
    await limited(h, route, {});
    h.w.scriptRpc('r1_meet_public_throttle_hit', { data: { status: 'ok', over: [0] }, error: null });
    await hit(h, route, { token: b.token }, 503, 'temporarily_unavailable');
    h.off();
    await hit(h, route, { token: b.token }, 503, 'booking_disabled');
    finish(route);
  });

  it('POST /api/r1/book/manage/move', async () => {
    const route = '/api/r1/book/manage/move';
    const h = world();
    const b = await h.w.seedManaged();
    const move = (slot: string) => ({ token: b.token, slot_start: slot, grid_token: h.grid() });
    // Its own slot is the replay of a committed move: 200 moved with that slot, nothing changed.
    const own = await hit(h, route, move(b.input.startAt), 200);
    expect(own.body).toEqual({ status: 'moved', start_at: b.input.startAt, end_at: b.input.endAt });
    // No move left: move_not_allowed before anything else happens.
    b.row.move_count = h.w.publicConfig.maxMoves;
    await hit(h, route, move('2030-01-01T06:30:00.000Z'), 409, 'move_not_allowed');
    b.row.move_count = 0;
    h.w.db.settings.admits = false;
    await hit(h, route, move('2030-01-01T06:30:00.000Z'), 409, 'slot_unavailable');
    h.w.db.settings.admits = true;
    const moved = await hit(h, route, move('2030-01-01T06:30:00.000Z'), 200);
    expect(moved.body).toEqual({ status: 'moved', start_at: '2030-01-01T06:30:00.000Z', end_at: '2030-01-01T07:15:00.000Z' });
    await hit(h, route, { token: b.token, slot_start: '2030-01-01T06:30:00.000Z' }, 400, 'invalid_request');
    await hit(h, route, { ...move('2030-01-01T07:00:00.000Z'), token: 'F'.repeat(43) }, 404, 'not_found');
    await limited(h, route, {});
    h.w.db.settings.paused = true;
    await hit(h, route, move('2030-01-01T07:00:00.000Z'), 503, 'temporarily_unavailable');
    h.off();
    await hit(h, route, move('2030-01-01T07:00:00.000Z'), 503, 'booking_disabled');
    finish(route);
  });

  it('POST /api/r1/book/manage/cancel', async () => {
    const route = '/api/r1/book/manage/cancel';
    const h = world();
    const b = await h.w.seedManaged();
    // A dispatched bot: an interview about to start is never cancelled from the link.
    setStatus(h, b.input.bookingId, 'bot_joining');
    await hit(h, route, { token: b.token, withdraw_consent: false }, 409, 'cancel_not_allowed');
    Object.assign(h.w.db.booking(b.input.bookingId)!, { status: 'pending', reason: 'eligible', recall_bot_id: null });
    const cancelled = await hit(h, route, { token: b.token, withdraw_consent: true }, 200);
    expect(cancelled.body).toEqual({ status: 'cancelled' });
    // already_cancelled answers the same documented 200.
    expect((await hit(h, route, { token: b.token, withdraw_consent: false }, 200)).body).toEqual({ status: 'cancelled' });
    await hit(h, route, { token: b.token }, 400, 'invalid_request');
    await hit(h, route, { token: 'H'.repeat(43), withdraw_consent: false }, 404, 'not_found');
    await limited(h, route, {});
    h.w.scriptRpc('r1_meet_public_throttle_hit', { data: null, error: { code: '08006', message: 'down' } });
    await hit(h, route, { token: b.token, withdraw_consent: false }, 503, 'temporarily_unavailable');
    h.off();
    await hit(h, route, { token: b.token, withdraw_consent: false }, 503, 'booking_disabled');
    finish(route);
  });

  it('POST /api/r1/book/manage/consent', async () => {
    const route = '/api/r1/book/manage/consent';
    const h = world();
    const b = await h.w.seedManaged();
    const ok = await hit(h, route, { token: b.token, consent: h.consent() }, 200);
    expect(ok.body).toEqual({ status: 'consented' });
    const stale = await hit(h, route, { token: b.token, consent: { ...h.consent(), template_version: 'older' } }, 409, 'consent_stale');
    expect(stale.body).toEqual({ error: 'consent_stale', template_version: h.w.template.version });
    await hit(h, route, { token: b.token, consent: { ...h.consent(), in_india: false } }, 400, 'invalid_request');
    await hit(h, route, { token: 'J'.repeat(43), consent: h.consent() }, 404, 'not_found');
    await limited(h, route, {});
    h.w.db.tables.interview_round_consent_templates.length = 0;
    await hit(h, route, { token: b.token, consent: h.consent() }, 503, 'temporarily_unavailable');
    h.w.db.tables.interview_round_consent_templates.push(h.w.template);
    setStatus(h, b.input.bookingId, 'in_call');
    await hit(h, route, { token: b.token, consent: h.consent() }, 409, 'cancel_not_allowed');
    h.off();
    await hit(h, route, { token: b.token, consent: h.consent() }, 503, 'booking_disabled');
    finish(route);
  });
});

describe('the booking sources, the spec and the request schemas', () => {
  const sources = [
    '../routes/r1-book.ts',
    '../lib/r1/meet/public/http.ts',
    '../lib/r1/meet/public/book.ts',
    '../lib/r1/meet/public/manage.ts',
    '../lib/r1/meet/public/slots-service.ts',
  ].map(read).join('\n');
  const http = read('../lib/r1/meet/public/http.ts');
  const union = /export type R1PublicError =([^;]+);/.exec(http)![1]!;
  const publicWords = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!).sort();

  it('every public error word is documented, and every documented word is one of them (or the 429 envelope)', () => {
    expect(publicWords).toEqual(['already_booked', 'booking_disabled', 'cancel_not_allowed', 'choose_application', 'consent_stale',
      'invalid_request', 'move_not_allowed', 'not_found', 'slot_unavailable', 'temporarily_unavailable']);
    const blocks = ALL.map(sectionFor).join('\n');
    for (const word of publicWords) expect(blocks, word).toMatch(new RegExp(`\\b${word}\\b`));
    // Each word a source passes to the closed helpers is one of the union's words.
    const passed = new Set<string>();
    for (const match of sources.matchAll(/(?:r1PublicError|refuse|r1PublicRefuse)\(\s*'([a-z_]+)'/g)) passed.add(match[1]!);
    expect(passed.size).toBeGreaterThan(5);
    for (const word of passed) expect(publicWords, word).toContain(word);
    for (const route of ALL) {
      for (const word of documentedWords(route)) {
        expect([...publicWords, 'rate_limit_exceeded'], `${route} ${word}`).toContain(word);
      }
    }
  });

  it('every block is tags [r1], security [], a closed inline request and the right operation', () => {
    for (const route of ALL) {
      const op = operation(route);
      expect(op.tags, route).toEqual(['r1']);
      expect(op.security, route).toEqual([]);
      expect(String(op.description), route).not.toMatch(/\bDex\b/);
      const requestBody = op.requestBody as YMap | undefined;
      if (ROUTES[route] === 'get') {
        expect(requestBody, route).toBeUndefined();
        continue;
      }
      expect(requestBody?.required, route).toBe(true);
      const schema = ((requestBody!.content as YMap)['application/json'] as YMap).schema as YMap;
      expect(schema.type, route).toBe('object');
      expect(schema.additionalProperties, route).toBe(false);
      for (const status of Object.keys(responses(route))) {
        const body = bodySchema(route, Number(status));
        expect(body?.additionalProperties, `${route} ${status}`).toBe(false);
      }
    }
  });

  // The strict code schemas and the documented request schemas: the same keys, the same bounds.
  const h = { grid: `g1.${Date.UTC(2030, 0, 1)}.${'A'.repeat(43)}`, token: 'K'.repeat(43) };
  const consent = { template_version: '2030-01', consents: ['ai_interview'], in_india: true };
  const VALID: Record<Exclude<Route, '/api/r1/book/consent-template' | '/api/r1/book/slots'>, [z.ZodType<unknown>, Record<string, unknown>]> = {
    '/api/r1/book': [r1PublicBookSchema, { request_id: '3f2b8c1e-9a4d-4c7b-8e2f-1a2b3c4d5e6f', name: 'A Person', email: 'a@example.invalid',
      phone: '+919800000000', slot_start: '2030-01-01T06:00:00.000Z', grid_token: h.grid, consent, website: '' }],
    '/api/r1/book/manage': [r1PublicManageSchema, { token: h.token }],
    '/api/r1/book/manage/move': [r1PublicMoveSchema, { token: h.token, slot_start: '2030-01-01T06:00:00+05:30', grid_token: h.grid }],
    '/api/r1/book/manage/cancel': [r1PublicCancelSchema, { token: h.token, withdraw_consent: false }],
    '/api/r1/book/manage/consent': [r1PublicReconsentSchema, { token: h.token, consent }],
  };
  const schemaOf = (route: Route) => (((operation(route).requestBody as YMap).content as YMap)['application/json'] as YMap).schema as YMap;
  const accepts = (code: z.ZodType<unknown>, value: unknown) => code.safeParse(value).success;
  const documentedOk = (spec: YMap, value: unknown) => {
    const errors = validateSchema(value, spec, SPEC);
    boundErrors(value, spec, '$', errors);
    return errors.length === 0;
  };

  it.each(Object.keys(VALID))('%s: required keys, closed objects and every documented bound agree with the code', (route) => {
    const [code, valid] = VALID[route as keyof typeof VALID];
    const spec = schemaOf(route as Route);
    expect(accepts(code, valid), 'code accepts the sample').toBe(true);
    expect(documentedOk(spec, valid), 'spec accepts the sample').toBe(true);
    expect([...(spec.required as string[])].sort()).toEqual(Object.keys(valid).sort());
    // The one optional key: the choice step's option on POST /api/r1/book (0151).
    const optional = route === '/api/r1/book' ? ['option'] : [];
    expect(Object.keys(spec.properties as YMap).sort()).toEqual([...Object.keys(valid), ...optional].sort());
    for (const key of optional) expect(accepts(code, { ...valid, [key]: '' }), `code with the optional ${key}`).toBe(true);
    for (const key of Object.keys(valid)) {
      const { [key]: _dropped, ...without } = valid;
      expect(accepts(code, without), `code without ${key}`).toBe(false);
      expect(documentedOk(spec, without), `spec without ${key}`).toBe(false);
    }
    expect(accepts(code, { ...valid, extra: 1 }), 'code with an extra key').toBe(false);
    expect(documentedOk(spec, { ...valid, extra: 1 }), 'spec with an extra key').toBe(false);
    // Every string bound and every nested consent bound, at the edge and one past it.
    const variants: Array<[string, Record<string, unknown>, boolean]> = [];
    for (const [key, property] of Object.entries(spec.properties as YMap) as Array<[string, YMap]>) {
      if (property.type === 'string' && typeof property.maxLength === 'number' && typeof property.pattern !== 'string') {
        variants.push([`${key} at max`, { ...valid, [key]: edge(key, property.maxLength) }, true]);
        variants.push([`${key} past max`, { ...valid, [key]: edge(key, property.maxLength + 1) }, false]);
      }
      if (property.type === 'string' && typeof property.minLength === 'number' && property.minLength > 0) {
        variants.push([`${key} empty`, { ...valid, [key]: '' }, false]);
      }
      if (property.type === 'string' && typeof property.pattern === 'string') {
        variants.push([`${key} off pattern`, { ...valid, [key]: `${String(valid[key])}!` }, false]);
      }
      if (key === 'consent') {
        const base = valid.consent as typeof consent;
        variants.push(['consent extra key', { ...valid, consent: { ...base, extra: true } }, false]);
        variants.push(['consent no items', { ...valid, consent: { ...base, consents: [] } }, false]);
        variants.push(['consent 8 items', { ...valid, consent: { ...base, consents: Array.from({ length: 8 }, (_, i) => `k${i}`) } }, true]);
        variants.push(['consent 9 items', { ...valid, consent: { ...base, consents: Array.from({ length: 9 }, (_, i) => `k${i}`) } }, false]);
        variants.push(['consent repeated item', { ...valid, consent: { ...base, consents: ['ai_interview', 'ai_interview'] } }, false]);
        variants.push(['consent bad key', { ...valid, consent: { ...base, consents: ['Not-A-Key'] } }, false]);
        variants.push(['consent version 64', { ...valid, consent: { ...base, template_version: 'v'.repeat(64) } }, true]);
        variants.push(['consent version 65', { ...valid, consent: { ...base, template_version: 'v'.repeat(65) } }, false]);
        variants.push(['consent version empty', { ...valid, consent: { ...base, template_version: '' } }, false]);
        variants.push(['consent in_india a string', { ...valid, consent: { ...base, in_india: 'true' } }, false]);
      }
      if (property.type === 'boolean') variants.push([`${key} a string`, { ...valid, [key]: 'false' }, false]);
    }
    expect(variants.length).toBeGreaterThan(0);
    for (const [label, value, ok] of variants) {
      expect(accepts(code, value), `code: ${label}`).toBe(ok);
      expect(documentedOk(spec, value), `spec: ${label}`).toBe(ok);
    }
  });

  it('the slot instant: what the code accepts, the spec pattern accepts (zoned, real dates only)', () => {
    const pattern = new RegExp((((schemaOf('/api/r1/book').properties as YMap).slot_start as YMap).pattern) as string);
    const base = VALID['/api/r1/book'][1];
    for (const slot of ['2030-01-01T06:00:00.000Z', '2030-01-01T11:30:00+05:30', '2030-01-01T06:00:00Z', '2030-01-01t06:00:00z']) {
      expect(accepts(r1PublicBookSchema, { ...base, slot_start: slot }), slot).toBe(true);
      expect(pattern.test(slot), slot).toBe(true);
    }
    // RFC 3339 (the spec's format: date-time) requires the seconds, so both refuse them missing (S06-T6-3).
    expect(((schemaOf('/api/r1/book').properties as YMap).slot_start as YMap).format).toBe('date-time');
    for (const slot of ['2030-01-01T06:00Z', '2030-01-01T11:30+05:30', '2030-01-01T06:00:00', '2030-01-01 06:00:00Z', '2030-01-01T24:00:00Z', 'tomorrow']) {
      expect(accepts(r1PublicBookSchema, { ...base, slot_start: slot }), slot).toBe(false);
      expect(pattern.test(slot), slot).toBe(false);
    }
    // A calendar rollover passes the lexical pattern but the code refuses it (documented in words).
    expect(accepts(r1PublicBookSchema, { ...base, slot_start: '2030-02-30T06:00:00Z' })).toBe(false);
    expect(sectionFor('/api/r1/book')).toMatch(/real calendar date/);
  });
});

/**
 * A string of exactly `length` characters. The typed email and phone are bounded text at the schema
 * (a lexically odd value is a matching input, never a schema refusal), so plain filler is enough.
 */
function edge(_key: string, length: number): string {
  return 'x'.repeat(length);
}
