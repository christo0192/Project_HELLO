/**
 * M044 S01: PUT /api/interview-rounds/meet-bookings/{id}/staff-trial, the staff-trial marker (dark).
 *
 * What this pins:
 *  - admin only (viewer and interviewer 403 before any read), an inactive admin refused and recorded;
 *  - the body is exactly `{ staff_trial: <boolean> }` (400 invalid_body), the id a uuid (400 invalid_id);
 *  - dark: 404 not_found while Meet is off, with zero database calls;
 *  - only while the booking has no bot: each of the four bot-less statuses with no bot changes; every
 *    other status, and a bot-less status that holds a bot, is 409 staff_trial_locked with no write;
 *  - the write is ONE conditional update that repeats the status list, `recall_bot_id is null` and the
 *    value it replaces, and touches staff_trial only; a bot attached between the read and the write
 *    is 409 and nothing changes;
 *  - idempotent: the value it already has is 200 changed false, no write, no audit, whatever the status;
 *  - every change is audited once (resource.update, resource r1_meet_booking_staff_trial, the booking
 *    id and the value), fail-closed: an audit that cannot be written answers 500;
 *  - the answer is the detail's thirteen fields plus `changed`, valid against the spec.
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
import { R1_MEET_BOOKING_FIELDS, R1_MEET_BOOKING_STATUSES } from '../lib/r1/meet/bookings-read.js';
import { R1_MEET_UNDISPATCHED_STATUSES } from '../lib/r1/meet/runtime-store.js';
import { R1_MEET_STAFF_TRIAL_STATUSES } from '../lib/r1/meet/staff-trial.js';
import { createR1MeetBookingsRouter } from '../routes/r1-meet-bookings.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';

type Row = Record<string, unknown>;

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEC = parseYamlDocument(readFileSync(path.resolve(here, '../../openapi/openapi.yaml'), 'utf8'));
const ROUTE = '/api/interview-rounds/meet-bookings/{id}/staff-trial';
const OK_SCHEMA = ((((((SPEC.paths as YMap)[ROUTE] as YMap).put as YMap).responses as YMap)['200'] as YMap).content as YMap)[
  'application/json'
] as YMap;

const ADMIN = '40000000-0000-4000-8000-000000000001';
const BOOKING = '60000000-0000-4000-8000-0000000000aa';
const LETTERED = 'abcdef01-0000-4000-8000-0000000000ef';
const BOT = '70000000-0000-4000-8000-0000000000a5';
const url = (id: string = BOOKING): string => `/api/interview-rounds/meet-bookings/${id}/staff-trial`;

function bookingRow(over: Row = {}): Row {
  return {
    id: BOOKING,
    ashby_interview_event_id: null,
    ashby_schedule_id: null,
    ashby_application_id: '70000000-0000-4000-8000-0000000000a1',
    candidate_id: '10000000-0000-4000-8000-000000000001',
    round_id: '20000000-0000-4000-8000-000000000001',
    objective_profile: 'r1_dex_sales',
    status: 'pending',
    reason: 'eligible',
    version: 0,
    key_attempt: 0,
    meet_url: 'https://meet.google.com/abc-defg-hij',
    start_at: '2026-12-12T04:30:00+00:00',
    end_at: '2026-12-12T05:00:00+00:00',
    recall_bot_id: null,
    ticket_digest: null,
    session_id: null,
    created_at: '2026-12-10T09:00:00.123456+00:00',
    updated_at: '2026-12-10T09:30:00.654321+00:00',
    source: 'public_page',
    staff_trial: false,
    video_source: null,
    ...over,
  };
}

// ── A recording double of the bookings table ─────────────────────────────────

type Op = [string, ...unknown[]];
interface Db {
  rows: Row[];
  calls: Op[][];
  failWith: 'error' | null;
  /** Runs right before an update applies (a bot attached by another run, say). */
  beforeUpdate: (() => void) | null;
}
const db: Db = { rows: [], calls: [], failWith: null, beforeUpdate: null };

function project(row: Row, columns: string): Row {
  const out: Row = {};
  for (const column of columns.split(',').map((c) => c.trim()).filter(Boolean)) out[column] = row[column];
  return out;
}

function queryDouble(table: string) {
  expect(table).toBe('r1_meet_bookings');
  const ops: Op[] = [];
  db.calls.push(ops);
  const filters: Array<(row: Row) => boolean> = [];
  let columns = '*';
  let patch: Row | null = null;
  let returning: string | null = null;
  const matched = () => db.rows.filter((row) => filters.every((f) => f(row)));
  const run = (): { data: unknown; error: unknown } => {
    if (db.failWith === 'error') return { data: null, error: { message: 'relation unavailable' } };
    if (patch !== null) {
      db.beforeUpdate?.();
      const hit = matched();
      for (const row of hit) Object.assign(row, patch);
      return { data: hit.map((row) => project(row, returning ?? 'id')), error: null };
    }
    return { data: matched().map((row) => project(row, columns)), error: null };
  };
  const q = {
    select: (cols: string) => {
      ops.push(['select', cols]);
      if (patch !== null) returning = cols;
      else columns = cols;
      return q;
    },
    update: (value: Row) => {
      ops.push(['update', value]);
      patch = value;
      return q;
    },
    eq: (column: string, value: unknown) => {
      ops.push(['eq', column, value]);
      filters.push((row) => row[column] === value);
      return q;
    },
    in: (column: string, values: unknown[]) => {
      ops.push(['in', column, values]);
      filters.push((row) => values.includes(row[column]));
      return q;
    },
    is: (column: string, value: null) => {
      ops.push(['is', column, value]);
      filters.push((row) => row[column] === null);
      return q;
    },
    maybeSingle: async () => {
      ops.push(['maybeSingle']);
      const result = run();
      if (result.error) return result;
      const found = result.data as Row[];
      return { data: found[0] ?? null, error: null };
    },
    then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
  };
  return q;
}

const fakeDb = { from: (table: string) => queryDouble(table), rpc: () => { throw new Error('no rpc expected'); } };
const updates = (): Op[][] => db.calls.filter((ops) => ops.some((op) => op[0] === 'update'));

// ── The app ──────────────────────────────────────────────────────────────────

let meetOn = true;
let audits: AuditEntry[] = [];
let originalSink: AuditSink;

function appFor(role: 'admin' | 'viewer' | 'interviewer' | null = 'admin', active = true) {
  const app = express();
  app.use(express.json());
  if (role !== null) {
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ADMIN, appRole: role, active };
      next();
    });
  }
  app.use('/api', createR1MeetBookingsRouter({ db: fakeDb as never, meetActive: () => meetOn }));
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: 'internal' });
  });
  return app;
}

const put = (body: unknown, options: { id?: string; role?: 'admin' | 'viewer' | 'interviewer' | null; active?: boolean } = {}) =>
  request(appFor(options.role === undefined ? 'admin' : options.role, options.active ?? true))
    .put(url(options.id))
    .set('Content-Type', 'application/json')
    .send(typeof body === 'string' ? body : JSON.stringify(body));

beforeEach(() => {
  db.rows = [];
  db.calls = [];
  db.failWith = null;
  db.beforeUpdate = null;
  meetOn = true;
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
  it.each(['viewer', 'interviewer'] as const)('a %s is refused (403) before any read', async (role) => {
    db.rows.push(bookingRow());
    const res = await put({ staff_trial: true }, { role });
    expect(res.status).toBe(403);
    expect(db.calls).toEqual([]);
    expect(db.rows[0]!.staff_trial).toBe(false);
  });
  it('no account: 403', async () => {
    const res = await put({ staff_trial: true }, { role: null });
    expect(res.status).toBe(403);
    expect(db.calls).toEqual([]);
  });
  it('an inactive admin: 403 access_denied, recorded, nothing read', async () => {
    db.rows.push(bookingRow());
    const res = await put({ staff_trial: true }, { active: false });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'access_denied' });
    expect(db.calls).toEqual([]);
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
    db.rows.push(bookingRow());
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_body' });
    expect(db.calls).toEqual([]);
  });
  it('a malformed id: 400 invalid_id; an upper-case one is canonicalised', async () => {
    expect((await put({ staff_trial: true }, { id: 'not-a-uuid' })).body).toEqual({ error: 'invalid_id' });
    db.rows.push(bookingRow({ id: LETTERED }));
    const res = await put({ staff_trial: true }, { id: LETTERED.toUpperCase() });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: LETTERED, staff_trial: true, changed: true });
  });
  it('Meet off: 404 not_found, nothing read', async () => {
    meetOn = false;
    db.rows.push(bookingRow());
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(db.calls).toEqual([]);
  });
  it('no such booking: 404 not_found', async () => {
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(audits).toEqual([]);
  });
});

// ── Only while there is no bot ───────────────────────────────────────────────

describe('only while the booking has no bot', () => {
  it('the four statuses are the undispatched ones without bot_scheduled', () => {
    expect([...R1_MEET_STAFF_TRIAL_STATUSES]).toEqual(R1_MEET_UNDISPATCHED_STATUSES.filter((s) => s !== 'bot_scheduled'));
    expect(Object.isFrozen(R1_MEET_STAFF_TRIAL_STATUSES)).toBe(true);
  });

  it.each([...R1_MEET_STAFF_TRIAL_STATUSES])('%s, no bot: marked with one guarded update, audited once', async (status) => {
    db.rows.push(bookingRow({ status }));
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ id: BOOKING, status, staff_trial: true, changed: true });
    expect(Object.keys(res.body)).toEqual([...R1_MEET_BOOKING_FIELDS, 'changed']);
    expect(validateSchema(res.body, OK_SCHEMA.schema, SPEC)).toEqual([]);
    expect(updates()).toEqual([[
      ['update', { staff_trial: true }],
      ['eq', 'id', BOOKING],
      ['in', 'status', ['pending', 'unmatched_application', 'unmapped_scheduler', 'blocked']],
      ['is', 'recall_bot_id', null],
      ['eq', 'staff_trial', false],
      ['select', 'id'],
    ]]);
    // Only the marker: the status, generation and updated_at the runtime reads are untouched.
    expect(db.rows[0]).toEqual(bookingRow({ status, staff_trial: true }));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      event: 'resource.update',
      userId: ADMIN,
      userRole: 'admin',
      method: 'PUT',
      statusCode: 200,
      metadata: { resource: 'r1_meet_booking_staff_trial', booking_id: BOOKING, staff_trial: true },
    });
  });

  it('unmark works the same way', async () => {
    db.rows.push(bookingRow({ staff_trial: true }));
    const res = await put({ staff_trial: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: false, changed: true });
    expect(updates()[0]).toContainEqual(['eq', 'staff_trial', true]);
    expect(audits[0]!.metadata).toMatchObject({ staff_trial: false });
  });

  it.each(R1_MEET_BOOKING_STATUSES.filter((s) => !(R1_MEET_STAFF_TRIAL_STATUSES as readonly string[]).includes(s)))(
    '%s: 409 staff_trial_locked, no write, no audit',
    async (status) => {
      db.rows.push(bookingRow({ status, recall_bot_id: status === 'cancelled' || status === 'failed' ? null : BOT }));
      const res = await put({ staff_trial: true });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'staff_trial_locked' });
      expect(updates()).toEqual([]);
      expect(db.rows[0]!.staff_trial).toBe(false);
      expect(audits).toEqual([]);
    },
  );

  it('a bot-less status that still names a bot (the database says so): 409', async () => {
    db.rows.push(bookingRow({ status: 'pending', recall_bot_id: BOT }));
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(409);
    expect(updates()).toEqual([]);
  });

  it('a bot attached between the read and the write: the guarded update matches nothing, 409, nothing changes', async () => {
    db.rows.push(bookingRow());
    db.beforeUpdate = () => Object.assign(db.rows[0]!, { status: 'bot_scheduled', recall_bot_id: BOT });
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'staff_trial_locked' });
    expect(db.rows[0]!.staff_trial).toBe(false);
    expect(audits).toEqual([]);
  });

  it('another admin set the same value first: 200 changed false, not audited', async () => {
    db.rows.push(bookingRow());
    db.beforeUpdate = () => Object.assign(db.rows[0]!, { staff_trial: true });
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: true, changed: false });
    expect(audits).toEqual([]);
  });
});

// ── Idempotent ───────────────────────────────────────────────────────────────

describe('idempotent', () => {
  it('the value it already has: 200 changed false, no write, no audit (even once a bot exists)', async () => {
    db.rows.push(bookingRow({ status: 'bot_scheduled', recall_bot_id: BOT, staff_trial: true, video_source: 'candidate' }));
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ staff_trial: true, video_source: 'candidate', changed: false });
    expect(validateSchema(res.body, OK_SCHEMA.schema, SPEC)).toEqual([]);
    expect(updates()).toEqual([]);
    expect(audits).toEqual([]);
  });
  it('twice in a row: one change, one audit', async () => {
    db.rows.push(bookingRow());
    expect((await put({ staff_trial: true })).body).toMatchObject({ changed: true });
    expect((await put({ staff_trial: true })).body).toMatchObject({ changed: false });
    expect(updates()).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });
});

// ── Failures ─────────────────────────────────────────────────────────────────

describe('failures', () => {
  it('a database error: 503 service_unavailable, not audited', async () => {
    db.rows.push(bookingRow());
    db.failWith = 'error';
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
    expect(audits).toEqual([]);
  });
  it('a drifted row: 503', async () => {
    db.rows.push(bookingRow({ staff_trial: null }));
    expect((await put({ staff_trial: true })).status).toBe(503);
  });
  it('an audit that cannot be written: 500 (fail-closed)', async () => {
    db.rows.push(bookingRow());
    setAuditSink(async () => {
      throw new Error('sink down');
    });
    const res = await put({ staff_trial: true });
    expect(res.status).toBe(500);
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
    const schema = OK_SCHEMA.schema as YMap;
    expect(schema.required).toEqual([...R1_MEET_BOOKING_FIELDS, 'changed']);
  });
});
