/**
 * M044 S01: PUT /api/interview-rounds/meet-bookings/{id}/staff-trial, the staff-trial marker (dark).
 * The HTTP side; the replace of a scheduled bot is pinned in r1-meet-staff-trial-replace.test.ts.
 *
 * What this pins:
 *  - admin and interviewer (M056; a viewer 403 before any read), an inactive one refused and recorded;
 *  - the body is exactly `{ staff_trial: <boolean> }` (400 invalid_body), the id a uuid (400 invalid_id);
 *  - dark: 404 not_found while Meet is off, with zero database calls;
 *  - a bot-less booking: ONE conditional update that repeats the status list, `recall_bot_id is null`
 *    and the value it replaces, touching staff_trial only;
 *  - a scheduled bot: replaced under `R1_MEET_VIDEO_SOURCE=staff` (200 bot_replaced true), only the
 *    marker stored otherwise; a dispatched, joining or finished booking is 409 staff_trial_locked with
 *    its reason, and nothing changes;
 *  - idempotent: the value it already has is 200 changed false, no write, no audit;
 *  - every change of the marker is audited once, fail-closed (an audit that cannot be written is 500);
 *  - the answer is the detail's thirteen fields plus `changed` and `bot_replaced`, valid against the spec.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock('../lib/supabase.js', () => ({ supabase: { from: mocks.from, rpc: mocks.rpc } }));

import { getAuditSink, setAuditSink, type AuditEntry, type AuditSink } from '../lib/audit.js';
import { R1_MEET_BOOKING_FIELDS } from '../lib/r1/meet/bookings-read.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { R1_MEET_UNDISPATCHED_STATUSES } from '../lib/r1/meet/runtime-store.js';
import { R1_MEET_STAFF_TRIAL_STATUSES } from '../lib/r1/meet/staff-trial.js';
import { createR1MeetBookingsRouter } from '../routes/r1-meet-bookings.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';
import { createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEC = parseYamlDocument(readFileSync(path.resolve(here, '../../openapi/openapi.yaml'), 'utf8'));
const ROUTE = '/api/interview-rounds/meet-bookings/{id}/staff-trial';
const OK_SCHEMA = ((((((SPEC.paths as YMap)[ROUTE] as YMap).put as YMap).responses as YMap)['200'] as YMap).content as YMap)[
  'application/json'
] as YMap;
const ADMIN = '40000000-0000-4000-8000-000000000001';
type Role = 'admin' | 'viewer' | 'interviewer' | null;

// ── The harness, with a recorder of the table calls the route makes ────────────

let h: R1MeetHarness;
let env: Record<string, string>;
let meetOn = true;
let audits: AuditEntry[] = [];
let originalSink: AuditSink;
/** Every query-builder call on r1_meet_bookings, in order, per query. */
let queries: Array<Array<[string, ...unknown[]]>> = [];

function recorded(client: R1MeetHarness['db']['client']) {
  const wrap = (target: object, ops: Array<[string, ...unknown[]]>): unknown =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver) as unknown;
        if (typeof value !== 'function' || prop === 'then') return typeof value === 'function' ? value.bind(obj) : value;
        return (...args: unknown[]) => {
          ops.push([String(prop), ...args]);
          const next = (value as (...a: unknown[]) => unknown).apply(obj, args);
          return next !== null && typeof next === 'object' && !(next instanceof Promise) ? wrap(next as object, ops) : next;
        };
      },
    });
  return new Proxy(client, {
    get(obj, prop, receiver) {
      if (prop !== 'from') return Reflect.get(obj, prop, receiver);
      return (table: string) => {
        const ops: Array<[string, ...unknown[]]> = [];
        if (table === 'r1_meet_bookings') queries.push(ops);
        return wrap(obj.from(table) as object, ops);
      };
    },
  });
}

function appFor(role: Role = 'admin', active = true) {
  const app = express();
  app.use(express.json());
  if (role !== null) {
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ADMIN, appRole: role, active };
      next();
    });
  }
  app.use('/api', createR1MeetBookingsRouter({
    db: recorded(h.db.client) as never,
    meetActive: () => meetOn,
    recall: () => h.client,
    enqueue: (spec) => h.deps.enqueue(spec),
    log: h.deps.log,
    now: () => h.now(),
    env: () => env,
    cutoffMinutes: () => 30,
  }));
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: 'internal' });
  });
  return app;
}

const put = (id: string, body: unknown, options: { role?: Role; active?: boolean } = {}) =>
  request(appFor(options.role === undefined ? 'admin' : options.role, options.active ?? true))
    .put(`/api/interview-rounds/meet-bookings/${id}/staff-trial`)
    .set('Content-Type', 'application/json')
    .send(typeof body === 'string' ? body : JSON.stringify(body));

/** A pending booking with no bot (as the create RPC writes it). */
async function pending(): Promise<string> {
  const created = await h.createBooking({ eventId: fixtureId() });
  h.requests.length = 0;
  return created.bookingId;
}

/** A booking whose bot is scheduled (created as today: speaker). */
async function withBot(): Promise<string> {
  const id = await pending();
  await ensureBot(h.deps, id, h.meta());
  h.requests.length = 0;
  return id;
}

const updates = () => queries.filter((ops) => ops.some((op) => op[0] === 'update'));

beforeEach(() => {
  env = { R1_MEET_MEDIA_REQUIRED: 'off' };
  h = createR1MeetHarness({ env });
  meetOn = true;
  queries = [];
  audits = [];
  originalSink = getAuditSink();
  setAuditSink(async (entry) => {
    audits.push(entry);
  });
});

afterEach(() => {
  setAuditSink(originalSink);
});

// ── Who may ──────────────────────────────────────────────────────────────────

describe('who may', () => {
  it('an interviewer stores the marker as an admin does, audited in their name (M056)', async () => {
    const id = await pending();
    const res = await put(id, { staff_trial: true }, { role: 'interviewer' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: true, changed: true });
    expect(h.db.booking(id)!.staff_trial).toBe(true);
    expect(audits.map((a) => a.event)).toEqual(['resource.update']);
    expect(audits[0]).toMatchObject({ userRole: 'interviewer' });
  });
  it.each(['viewer'] as const)('a %s is refused (403) before any read', async (role) => {
    const id = await pending();
    queries = [];
    const res = await put(id, { staff_trial: true }, { role });
    expect(res.status).toBe(403);
    expect(queries).toEqual([]);
    expect(h.db.booking(id)!.staff_trial).toBe(false);
  });
  it('no account: 403', async () => {
    const res = await put(fixtureId(), { staff_trial: true }, { role: null });
    expect(res.status).toBe(403);
    expect(queries).toEqual([]);
  });
  it.each(['admin', 'interviewer'] as const)('an inactive %s: 403 access_denied, recorded, nothing read', async (role) => {
    const id = await pending();
    queries = [];
    const res = await put(id, { staff_trial: true }, { role, active: false });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'access_denied' });
    expect(queries).toEqual([]);
    expect(audits.map((a) => a.event)).toEqual(['rbac.access_denied']);
  });
});

// ── What it takes ────────────────────────────────────────────────────────────

describe('what it takes', () => {
  it.each([
    ['{}', 'an empty body'],
    [JSON.stringify({ staff_trial: 'true' }), 'a string'],
    [JSON.stringify({ staff_trial: 1 }), 'a number'],
    [JSON.stringify({ staff_trial: null }), 'null'],
    [JSON.stringify({ staff_trial: true, video_source: 'candidate' }), 'an extra key'],
    [JSON.stringify({ staffTrial: true }), 'another spelling'],
    [JSON.stringify([true]), 'an array'],
  ])('%s (%s): 400 invalid_body, nothing read', async (body) => {
    const id = await pending();
    queries = [];
    const res = await put(id, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_body' });
    expect(queries).toEqual([]);
  });
  it('a malformed id: 400 invalid_id; an upper-case one is canonicalised', async () => {
    expect((await put('not-a-uuid', { staff_trial: true })).body).toEqual({ error: 'invalid_id' });
    const id = await pending();
    const res = await put(id.toUpperCase(), { staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, staff_trial: true, changed: true, bot_replaced: false });
  });
  it('Meet off: 404 not_found, nothing read', async () => {
    meetOn = false;
    const id = await pending();
    queries = [];
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(queries).toEqual([]);
  });
  it('no such booking: 404 not_found, not audited', async () => {
    const res = await put(fixtureId(), { staff_trial: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(audits).toEqual([]);
  });
});

// ── A booking with no bot ────────────────────────────────────────────────────

describe('a booking with no bot', () => {
  it('the four statuses are the undispatched ones without bot_scheduled', () => {
    expect([...R1_MEET_STAFF_TRIAL_STATUSES]).toEqual(R1_MEET_UNDISPATCHED_STATUSES.filter((s) => s !== 'bot_scheduled'));
    expect(Object.isFrozen(R1_MEET_STAFF_TRIAL_STATUSES)).toBe(true);
  });

  it.each([...R1_MEET_STAFF_TRIAL_STATUSES])('%s: marked with one guarded update, audited once, no Recall call', async (status) => {
    const id = await pending();
    // 0142 pairs each status with its reasons.
    const reason = { pending: 'eligible', unmatched_application: 'application_unknown', unmapped_scheduler: 'scheduler_unmapped', blocked: 'bot_cap_reached' }[status];
    Object.assign(h.db.booking(id)!, { status, reason });
    // ...and an unmatched booking has no candidate and no round, an unmapped one no round.
    if (status === 'unmatched_application') Object.assign(h.db.booking(id)!, { candidate_id: null, round_id: null });
    if (status === 'unmapped_scheduler') h.db.booking(id)!.round_id = null;
    const before = { ...h.db.booking(id)! };
    queries = [];
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ id, status, staff_trial: true, changed: true, bot_replaced: false });
    expect(Object.keys(res.body)).toEqual([...R1_MEET_BOOKING_FIELDS, 'changed', 'bot_replaced']);
    expect(validateSchema(res.body, OK_SCHEMA.schema, SPEC)).toEqual([]);
    expect(updates()).toEqual([[
      ['update', { staff_trial: true }],
      ['eq', 'id', id],
      ['in', 'status', ['pending', 'unmatched_application', 'unmapped_scheduler', 'blocked']],
      ['is', 'recall_bot_id', null],
      ['eq', 'staff_trial', false],
      ['select', 'id'],
    ]]);
    // Only the marker: the status, generation and updated_at the runtime reads are untouched.
    expect(h.db.booking(id)).toEqual({ ...before, staff_trial: true });
    expect(h.requests).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      event: 'resource.update',
      userId: ADMIN,
      userRole: 'admin',
      method: 'PUT',
      statusCode: 200,
      metadata: { resource: 'r1_meet_booking_staff_trial', staff_trial: true, bot_replaced: false },
    });
    // The id goes through the audit's usual redaction (a run of ten digits in a fixture id is masked).
    expect(String(audits[0]!.metadata!.booking_id).slice(0, 24)).toBe(id.slice(0, 24));
  });

  it('unmark works the same way', async () => {
    const id = await pending();
    h.db.booking(id)!.staff_trial = true;
    const res = await put(id, { staff_trial: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: false, changed: true });
    expect(updates()[0]).toContainEqual(['eq', 'staff_trial', true]);
    expect(audits[0]!.metadata).toMatchObject({ staff_trial: false });
  });
});

// ── A booking whose bot is scheduled ─────────────────────────────────────────

describe('a booking whose bot is scheduled', () => {
  it('R1_MEET_VIDEO_SOURCE=staff: the bot is replaced (200 bot_replaced), audited once', async () => {
    env.R1_MEET_VIDEO_SOURCE = 'staff';
    const id = await withBot();
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'pending', staff_trial: true, video_source: 'speaker', changed: true, bot_replaced: true });
    expect(validateSchema(res.body, OK_SCHEMA.schema, SPEC)).toEqual([]);
    expect(h.requests.map((r) => r.op)).toEqual(['get', 'delete']);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ resource: 'r1_meet_booking_staff_trial', staff_trial: true, bot_replaced: true });
  });

  it('any other setting: only the marker is stored (one guarded update on the scheduled bot)', async () => {
    const id = await withBot();
    const bot = h.db.booking(id)!.recall_bot_id;
    queries = [];
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'bot_scheduled', staff_trial: true, bot_replaced: false });
    expect(h.requests).toEqual([]);
    expect(updates()).toEqual([[
      ['update', { staff_trial: true }],
      ['eq', 'id', id],
      ['eq', 'status', 'bot_scheduled'],
      ['eq', 'recall_bot_id', bot],
      ['eq', 'staff_trial', false],
      ['select', 'id'],
    ]]);
  });

  it('dispatched by Recall: 409 staff_trial_locked bot_dispatched, nothing changes, not audited', async () => {
    env.R1_MEET_VIDEO_SOURCE = 'staff';
    const id = await withBot();
    h.recall.markDispatched(h.db.booking(id)!.recall_bot_id as string);
    const before = { ...h.db.booking(id)! };
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'staff_trial_locked', reason: 'bot_dispatched' });
    expect(h.db.booking(id)).toEqual(before);
    expect(audits).toEqual([]);
  });

  it('inside the cutoff: 409 starting_soon', async () => {
    env.R1_MEET_VIDEO_SOURCE = 'staff';
    const id = await withBot();
    h.setNow(Date.parse(h.db.booking(id)!.start_at as string) - 10 * 60_000);
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'staff_trial_locked', reason: 'starting_soon' });
  });

  it.each([
    ['in_call', 'bot_dispatched'],
    ['bot_joining', 'bot_dispatched'],
    ['completed', 'finished'],
    ['cancelled', 'finished'],
  ])('%s: 409 %s, no write, no audit', async (status, reason) => {
    const id = await withBot();
    h.db.booking(id)!.status = status;
    queries = [];
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'staff_trial_locked', reason });
    expect(updates()).toEqual([]);
    expect(audits).toEqual([]);
  });
});

// ── Idempotent, and failures ─────────────────────────────────────────────────

describe('idempotent', () => {
  it('the value it already has: 200 changed false, no write, no audit, no Recall call', async () => {
    env.R1_MEET_VIDEO_SOURCE = 'staff';
    const id = await withBot();
    h.db.booking(id)!.staff_trial = true;
    queries = [];
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: true, changed: false, bot_replaced: false });
    expect(updates()).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(audits).toEqual([]);
  });
  it('twice in a row: one change, one audit', async () => {
    const id = await pending();
    expect((await put(id, { staff_trial: true })).body).toMatchObject({ changed: true });
    expect((await put(id, { staff_trial: true })).body).toMatchObject({ changed: false });
    expect(updates()).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });
});

describe('failures', () => {
  it('a database error: 503 service_unavailable, not audited', async () => {
    const id = await pending();
    h.db.failNext('r1_meet_bookings');
    const res = await put(id, { staff_trial: true });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(audits).toEqual([]);
  });
  it('a drifted row: 503', async () => {
    const id = await pending();
    h.db.booking(id)!.staff_trial = null;
    expect((await put(id, { staff_trial: true })).status).toBe(503);
  });
  it('an audit that cannot be written: 500 (fail-closed)', async () => {
    const id = await pending();
    setAuditSink(async () => {
      throw new Error('sink down');
    });
    expect((await put(id, { staff_trial: true })).status).toBe(500);
  });
});

// ── The spec ─────────────────────────────────────────────────────────────────

describe('the spec', () => {
  it('documents the PUT: admin, the exact body, the answers', () => {
    const op = ((SPEC.paths as YMap)[ROUTE] as YMap).put as YMap;
    expect(op.operationId).toBe('setR1MeetBookingStaffTrial');
    expect(op.security).toBeUndefined();
    const body = ((((op.requestBody as YMap).content as YMap)['application/json'] as YMap).schema) as YMap;
    expect(body).toMatchObject({ type: 'object', additionalProperties: false, required: ['staff_trial'] });
    expect(Object.keys(op.responses as YMap).sort()).toEqual(['200', '400', '403', '404', '409', '503']);
    expect((OK_SCHEMA.schema as YMap).required).toEqual([...R1_MEET_BOOKING_FIELDS, 'changed', 'bot_replaced']);
    expect(String(op.description)).toContain('replaced');
  });
});
