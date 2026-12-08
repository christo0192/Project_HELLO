/**
 * Five R1 interviews at the same time over Google Meet (owner 2026-12-08: "set the max interview to
 * 5 and make sure the /book page is also in sync with it. and also try making a test on simultaneous
 * call").
 *
 * The limit itself is the audited admin setting `r1_settings.max_concurrent_sessions`; these suites
 * prove what happens around it, without a real call:
 *   1. /book: with the limit at N the page offers N seats per slot (R1_MEET_PUBLIC_SLOT_CAPACITY
 *      unset), so N candidates racing for one slot through the REAL application all book, the next
 *      one is refused with the page's slot_unavailable answer, the grid then shows that slot full
 *      while other slots stay open, and the bot job of each booking schedules its own Recall bot.
 *   2. The bridge: five Meet bookings starting at the same minute, their five bridge pages calling
 *      the exchange at the same instant from ONE address through the real R1 rate limiters: five
 *      claims, five admissions at limit 5 (pool 16), five bound sessions, five joins; a sixth Meet
 *      interview at that moment is refused r1_busy (admission r1_in_flight).
 *   3. The per-address rate limits: five bridge pages behind one address following the page's
 *      worst-case schedule (every exchange call a 202, a tile report every 10 s) are never throttled.
 *
 * Synthetic data only (fixture ids, `.invalid` addresses); no network, no production client.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: { current: null as any },
  startRecording: vi.fn(),
}));

// Part 2's router reads the mocked client (the candidate harness database); part 1 never reaches it.
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => mocks.db.current.from(table),
    rpc: (fn: string, args: unknown) => mocks.db.current.rpc(fn, args),
  },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/recording-egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/recording-egress.js')>()),
  startAuthoritativeRecording: mocks.startRecording,
}));

import { createApp } from '../app.js';
import { getAuditSink, setAuditSink } from '../lib/audit.js';
import type { QueueJob } from '../lib/queue/types.js';
import { MemoryRateLimitStore, createRateLimitMiddleware, setRateLimitStore } from '../lib/rate-limit.js';
import {
  R1_CANDIDATE_LIMIT,
  R1_MEET_EXCHANGE_LIMIT,
  R1_MEET_TILE_REPORT_LIMIT,
  createR1MeetExchangeRateLimit,
  createR1MeetTileReportRateLimit,
  createR1RateLimit,
} from '../lib/r1/rate-limit.js';
import { R1_MEET_PUBLIC_INTEGER_KNOBS, type R1MeetPublicConfig } from '../lib/r1/meet/config.js';
import { createR1MeetDispatcher } from '../lib/r1/meet/dispatcher.js';
import type { R1MeetJobSpec } from '../lib/r1/meet/jobs.js';
import { mintR1MeetGridToken } from '../lib/r1/meet/public/tokens.js';
import type { R1MeetFlowDeps, R1MeetLog, R1MeetLogMeta } from '../lib/r1/meet/recall-actions.js';
import { createR1MeetStore } from '../lib/r1/meet/runtime-store.js';
import type { R1BookRouterDeps } from '../routes/r1-book.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';
import {
  NOW,
  ROLE,
  TEMPLATE,
  WORKER_SECRET,
  addMeetBooking,
  buildHarness,
  grantConsent,
  meetTicketDigest,
  runningDispatch,
  seedMeetRound,
  seedTables,
  type Harness,
} from './support/r1-candidate-harness.js';
import type { Row, Tables } from './support/r1-candidate-fake-db.js';
import type { DispatchLike } from '../lib/r1/worker-gate.js';

const ORIGIN = 'http://localhost:5173';
/** World clock starts 2030-01-01T03:00Z = 08:30 IST; 11:30 IST is bookable (60 min notice). */
const SLOT = '2030-01-01T06:00:00.000Z';
const SLOT_END = '2030-01-01T06:45:00.000Z';
/** Overlaps [SLOT, SLOT_END) on the 30-minute grid. */
const NEIGHBOUR = '2030-01-01T06:30:00.000Z';
/** Two hours later: no overlap. */
const LATER = '2030-01-01T08:00:00.000Z';
/** The page's knob unset: the default, which is what production runs. */
const UNSET_CAPACITY = R1_MEET_PUBLIC_INTEGER_KNOBS.R1_MEET_PUBLIC_SLOT_CAPACITY.default;

// ── 1. /book follows the limit ──────────────────────────────────────────────────────────────

function bookingJourney(limit: number) {
  const w = createR1MeetPublicBookingWorld();
  w.db.settings.effectiveConcurrency = limit;
  const config: Extract<R1MeetPublicConfig, { status: 'on' }> = {
    ...w.publicConfig,
    slot: { ...w.publicConfig.slot, slotCapacity: UNSET_CAPACITY },
  };
  const metas: R1MeetLogMeta[] = [];
  const log: R1MeetLog = Object.freeze({
    info: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); },
    warn: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); },
    error: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); },
  });
  const enqueue = async (spec: R1MeetJobSpec, opts?: { scheduledAt?: string }) => {
    w.db.enqueue(spec, opts?.scheduledAt === undefined ? {} : { scheduledAt: opts.scheduledAt });
  };
  const bookingIds: string[] = [];
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => config, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, log,
    source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall, enqueue,
    randomUuid: () => { const id = fixtureId(); bookingIds.push(id); return id; },
  };
  const app = createApp({
    nodeEnv: 'test',
    webOrigin: ORIGIN,
    authDeps: { getUser: (async () => ({ data: { user: null }, error: { message: 'no' } })) as never },
    auditSinkOverride: async () => undefined,
    r1BookDeps: deps,
  });
  const flow: R1MeetFlowDeps = {
    store: createR1MeetStore(w.client), recall: w.recall, enqueue, now: w.now, log, ticketSource: w.source, sleep: w.sleep,
    config: { dailyBotCap: 20, botNameOverride: null, armAtCreate: false, bridgePageUrl: 'https://world.example.invalid/candidate/r1/meet',
      recallRealtimeWebhookUrl: 'https://world.example.invalid/api/webhooks/recall/realtime', recall: { googleLoginGroupId: null },
      serviceUserId: w.staffId, multiHumanPolicy: 'observe' },
  };
  const dispatcher = createR1MeetDispatcher({ flowDeps: () => flow, active: () => true });

  /** Run every due `ensure_bot` job through the real dispatcher (the calendar and tag jobs stay queued). */
  async function runBotJobs(): Promise<string[]> {
    const ran: string[] = [];
    for (let i = 0; i < 40; i++) {
      const row = w.db.tables.job_queue.find((j) => j.name === 'r1-meet' && j.status === 'pending'
        && j.payload.kind === 'ensure_bot' && Date.parse(j.scheduled_at) <= w.now());
      if (!row) return ran;
      row.status = 'active';
      row.attempts += 1;
      const job: QueueJob<unknown> = { id: row.id, name: row.name, payload: structuredClone(row.payload), status: 'active',
        attempts: row.attempts, maxAttempts: row.max_attempts, priority: 0, scheduledAt: row.scheduled_at,
        createdAt: row.created_at, deferCount: row.defer_count ?? 0, ...(row.dedup_key ? { dedupKey: row.dedup_key } : {}) };
      const result = await dispatcher.handle(job);
      row.status = result === undefined ? 'completed' : 'pending';
      ran.push(result === undefined ? 'ensure_bot=done' : `ensure_bot=defer:${result.reasonCode}`);
    }
    throw new Error('five-at-once: the job loop did not settle');
  }

  /** A person of their own: a local candidate, an Ashby person and an Active application on the mapped job. */
  function seedPerson(n: number) {
    const candidateId = fixtureId(), applicationId = fixtureId(), personId = fixtureId();
    const email = `person-${n}@example.invalid`, phone = `+9190000000${String(n).padStart(2, '0')}`;
    const name = `Person ${n} Marker`;
    w.db.seedCandidate({ id: candidateId, name, email, phone_e164: phone, decision_use_blocked_at: null });
    Object.assign(w.db.linkApplication(applicationId, candidateId), { id: fixtureId(), external_candidate_id: personId, job_mapping_id: w.mappingId });
    w.applications.set(applicationId, { id: applicationId, status: 'Active', candidate: { id: personId }, job: { id: 'world-job' } });
    w.people.set(personId, { id: personId, name, primaryEmailAddress: { value: email }, emailAddresses: [{ value: email }],
      phoneNumbers: [{ value: phone }], applicationIds: [applicationId], doNotContact: false, fraudStatus: null });
    return { candidateId, applicationId, personId, email, phone, name };
  }

  const send = (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const call = method === 'GET' ? request(app).get(path) : request(app).post(path);
    return call.set('Origin', ORIGIN).set('User-Agent', 'five-at-once/1.0').send(body as object);
  };
  const bookBody = (person: { email: string; phone: string; name: string }, slotStart = SLOT) => ({
    request_id: fixtureId(), name: person.name, email: person.email, phone: person.phone, slot_start: slotStart,
    grid_token: mintR1MeetGridToken(w.now() - 3500, w.source)!, website: '',
    consent: { template_version: w.template.version, consents: [...w.template.required_consents], in_india: true },
  });
  /** The grid's answer for one start, as the page reads it. */
  const offered = async (start: string) => {
    const slots = await send('GET', '/api/r1/book/slots');
    expect(slots.status, slots.text).toBe(200);
    const all = slots.body.days.flatMap((d: { slots: unknown[] }) => d.slots) as { start_at: string; available: boolean }[];
    return all.find((s) => s.start_at === start)?.available;
  };
  const googleInserts = () => w.googleFake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/events'));
  const googleDeletes = () => w.googleFake.calls.filter((c) => c.method === 'DELETE');
  const recallCreates = () => w.recallFake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/bot/');
  return { w, app, config, metas, bookingIds, runBotJobs, seedPerson, send, bookBody, offered, googleInserts, googleDeletes, recallCreates };
}

describe('1. /book follows the R1 limit: N candidates race for one slot, N book', () => {
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
    vi.stubEnv('TRUSTED_PROXY', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('the production knob default is the product maximum, so the seats are the live limit', () => {
    expect(UNSET_CAPACITY).toBe(15);
  });

  it.each([2, 5])('limit %i: that many of six simultaneous bookings for one slot succeed; the rest get slot_unavailable', async (limit) => {
    const j = bookingJourney(limit);
    const { w } = j;
    const people = Array.from({ length: 6 }, (_, i) => j.seedPerson(i + 1));
    expect(await j.offered(SLOT)).toBe(true);
    w.advance(4000);

    // A real race: no commit runs until ALL six requests reached the create RPC, so all six passed
    // the grid check, the person checks and the Google preparation on the same open slot.
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const held = async (_args: Record<string, unknown>, next: () => Promise<unknown>) => {
      arrived += 1;
      if (arrived === people.length) release();
      await barrier;
      return next();
    };
    w.scriptRpc('r1_meet_create_round_from_public', ...people.map(() => held as never));
    const answers = await Promise.all(people.map((p) => j.send('POST', '/api/r1/book', j.bookBody(p))));
    expect(arrived).toBe(6);

    const booked = answers.filter((a) => a.status === 201);
    const refused = answers.filter((a) => a.status !== 201);
    expect(booked).toHaveLength(limit);
    for (const a of booked) expect(a.text).toBe(JSON.stringify({ status: 'booked', start_at: SLOT, end_at: SLOT_END }));
    expect(refused).toHaveLength(6 - limit);
    for (const a of refused) {
      expect(a.status).toBe(409);
      expect(a.text).toBe('{"error":"slot_unavailable"}');
    }
    // The create RPC got the seats the grid used: the limit.
    const creates = w.db.calls.filter((c) => c.kind === 'rpc' && c.name === 'r1_meet_create_round_from_public');
    // (The scripted seam and the fake each record the call: one booking id per request.)
    expect(new Set(creates.map((c) => (c.args as { p_booking_id: string }).p_booking_id)).size).toBe(6);
    for (const c of creates) expect((c.args as { p_slot_seats: number }).p_slot_seats).toBe(limit);
    // Exactly `limit` live bookings, rounds and consents; each refused attempt's own event deleted.
    const live = w.db.tables.r1_meet_bookings.filter((b) => b.start_at === SLOT && b.status === 'pending');
    expect(live).toHaveLength(limit);
    expect(new Set(live.map((b) => b.candidate_id)).size).toBe(limit);
    expect(w.db.tables.interview_rounds).toHaveLength(limit);
    expect(w.db.tables.interview_round_consents).toHaveLength(limit);
    expect(j.googleInserts()).toHaveLength(6);
    expect(j.googleDeletes()).toHaveLength(6 - limit);
    expect(w.db.tables.job_queue.filter((x) => x.name === 'r1-meet')).toHaveLength(3 * limit);

    // The grid now shows that slot (and the overlapping 12:00 IST one) full; a later slot stays open.
    w.advance(6000);
    expect(await j.offered(SLOT)).toBe(false);
    expect(await j.offered(NEIGHBOUR)).toBe(false);
    expect(await j.offered(LATER)).toBe(true);

    // One more candidate for that slot is refused by the page's own check: no Google event at all.
    const late = j.seedPerson(7);
    const before = j.googleInserts().length;
    const again = await j.send('POST', '/api/r1/book', j.bookBody(late));
    expect(again.status).toBe(409);
    expect(again.text).toBe('{"error":"slot_unavailable"}');
    expect(j.googleInserts()).toHaveLength(before);
    // ... and books the later slot without trouble.
    const elsewhere = await j.send('POST', '/api/r1/book', j.bookBody(late, LATER));
    expect(elsewhere.status, elsewhere.text).toBe(201);

    // Each booking's bot job schedules its own Recall bot for its own Meet.
    expect(await j.runBotJobs()).toEqual(Array(limit + 1).fill('ensure_bot=done'));
    expect(j.recallCreates()).toHaveLength(limit + 1);
    const meetUrls = j.recallCreates().map((c) => (c.body as { meeting_url: string }).meeting_url);
    expect(new Set(meetUrls).size).toBe(limit + 1);
    for (const b of live) expect(w.db.booking(b.id)).toMatchObject({ status: 'bot_scheduled' });
  });
});

// ── 2. Five bridges at the same instant ─────────────────────────────────────────────────────

const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'BROWSER_LIVEKIT_TARGET', 'R1_LIVEKIT_URL', 'R1_LIVEKIT_API_KEY',
  'R1_LIVEKIT_API_SECRET', 'R1_MEET_ENABLED'];
const R1_ENV = { url: 'wss://r1.example.test', key: 'r1-test-key', secret: 's'.repeat(32) };
/** A 43-character bridge ticket per booking (the minted length), built at run time. */
const ticketOf = (n: number) => 'mt' + 'q'.repeat(35) + String(n).padStart(6, '0');
const idOf = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * `count` Meet interviews whose slot starts at the same minute: each its own candidate, Meet round,
 * HR-attested consent and armed booking (a human is in the Meet, the ticket is unclaimed). Booking 1
 * is the harness's seeded one.
 */
function sameMinuteTables(count: number): Tables {
  const tables = seedMeetRound(seedTables());
  addMeetBooking(tables, { ticket_digest: meetTicketDigest(ticketOf(1)) });
  const seeded = tables.interview_rounds![0]!;
  for (let n = 2; n <= count; n++) {
    const candidateId = idOf('10000000', 900 + n);
    const roundId = idOf('20000000', 900 + n);
    tables.candidates!.push({ id: candidateId, name: `Meet Person ${n}`, resume_text: 'synthetic' });
    tables.interview_rounds!.push({ ...seeded, id: roundId, candidate_id: candidateId, role_id: ROLE, link_token_digest: null });
    grantConsent(tables, {
      id: `consent-five-${n}`,
      round_id: roundId,
      method: 'hr_attested_ashby',
      attested_by_external_id: '60000000-0000-4000-8000-0000000000f1',
      attested_at: new Date(NOW - 3_600_000).toISOString(),
      india_location_attested: true,
      template_id: TEMPLATE,
    });
    addMeetBooking(tables, {
      id: idOf('70000000', 900 + n),
      ashby_interview_event_id: idOf('71000000', 900 + n),
      ashby_schedule_id: idOf('72000000', 900 + n),
      ashby_application_id: idOf('73000000', 900 + n),
      recall_bot_id: idOf('74000000', 900 + n),
      candidate_id: candidateId,
      round_id: roundId,
      ticket_digest: meetTicketDigest(ticketOf(n)),
    });
  }
  return tables;
}

describe('2. five Meet bridges exchange at the same instant from one address (limit 5, pool 16)', () => {
  const saved: Record<string, string | undefined> = {};
  let originalSink: ReturnType<typeof getAuditSink>;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.R1_ENABLED = 'true';
    process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
    process.env.BROWSER_LIVEKIT_TARGET = 'r1';
    process.env.R1_LIVEKIT_URL = R1_ENV.url;
    process.env.R1_LIVEKIT_API_KEY = R1_ENV.key;
    process.env['R1_LIVEKIT_API_SECRET'] = R1_ENV.secret;
    mocks.startRecording.mockReset();
    mocks.startRecording.mockResolvedValue({ status: 'started', egressId: 'egress-must-not-happen' });
    originalSink = getAuditSink();
    setAuditSink(() => undefined);
    setRateLimitStore(new MemoryRateLimitStore());
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setAuditSink(originalSink);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  /**
   * The harness router behind the SAME rate limiters, in the same order, as app.ts mounts them for
   * `/api/r1/*` (the global per-IP bucket at its production size, then the R1 per-IP bucket, then the
   * exchange's per-ticket bucket). Every request comes from one address (supertest's loopback).
   */
  function fiveAtOnce(count: number): { h: Harness; app: express.Express } {
    // BROWSER_REQUIRE_MACHINE_AGENT_NAME is on in production: above a limit of 1 it must be (runbook,
    // "Concurrent R1 interviews", step 2), or every join but one waits at preparing.
    // LiveKit lists dispatches PER ROOM (worker-gate.ts listDispatch(roomName)); the shared harness
    // lister answers every room's dispatches for any room, which would let one interviewer's job
    // stand in for all five. This lister keeps them apart, and each worker is its own machine.
    const perRoom = new Map<string, DispatchLike[]>();
    let machines = 0;
    const h = buildHarness(sameMinuteTables(count), {
      meetEnabled: () => true, now: () => NOW, requireMachineAgentName: () => true,
      dispatches: () => ({ listDispatch: async (room: string) => [...(perRoom.get(room) ?? [])], deleteDispatch: async () => undefined }),
    });
    h.gate.ensureReadyWorker.mockImplementation(async () => {
      machines += 1;
      return { status: 'ready', machineId: `machine-${machines}`, epoch: 1, agentName: 'browser-screener' };
    });
    h.gate.dispatch.mockImplementation(async ({ roomName }: { roomName: string }) => {
      perRoom.set(roomName, [...(perRoom.get(roomName) ?? []), runningDispatch()]);
      return true;
    });
    mocks.db.current = h.db;
    Object.assign(h.tables.r1_settings![0]!, { livekit_target: 'r1', max_concurrent_sessions: 5 });
    h.tables.voice_worker_leases = Array.from({ length: 16 }, (_, i) => ({
      app: 'project-hello-voice', pipeline: 'browser', machine_id: `machine-${i + 1}`,
    }));
    const app = express();
    app.use(createRateLimitMiddleware({ config: { limit: 300, windowSec: 60, maxKeys: 100_000 }, prefix: 'global:ip:', useUserKey: false }));
    app.use('/api/r1', createR1RateLimit(60));
    app.post('/api/r1/meet/exchange', express.json({ limit: '4kb' }), createR1MeetExchangeRateLimit(60));
    app.use(h.app);
    return { h, app };
  }

  const exchange = (app: express.Express, body: Record<string, unknown>) =>
    request(app).post('/api/r1/meet/exchange').send(body);
  const liveSessions = (h: Harness) => h.tables.call_sessions!.filter((s: Row) =>
    s.interview_round_id && ['created', 'waiting', 'in_progress'].includes(String(s.status)));
  const refusals = (): Record<string, unknown>[] => errors.mock.calls.flatMap((args: unknown[]) => {
    try { return [JSON.parse(String(args[0])) as Record<string, unknown>]; } catch { return []; }
  }).filter((line: Record<string, unknown>) => line.error_category === 'r1_meet_admission_refused');

  it('five first calls together: five claims, five admissions, five bound sessions; then five joins', async () => {
    const { h, app } = fiveAtOnce(5);
    const opened = await Promise.all([1, 2, 3, 4, 5].map((n) => exchange(app, { ticket: ticketOf(n) })));
    for (const response of opened) {
      expect(response.status, response.text).toBe(202);
      expect(response.body.status).toBe('preparing');
    }
    expect(liveSessions(h)).toHaveLength(5);
    const bookings = h.tables.r1_meet_bookings!;
    expect(bookings.map((b: Row) => b.status)).toEqual(Array(5).fill('in_call'));
    expect(new Set(bookings.map((b: Row) => b.session_id)).size).toBe(5);
    for (const b of bookings) {
      const session = h.tables.call_sessions!.find((s: Row) => s.id === b.session_id)!;
      expect(session.interview_round_id).toBe(b.round_id);
    }
    expect(h.db.rpcCalls.filter((c) => c.fn === 'r1_admit_attempt')).toHaveLength(5);
    expect(refusals()).toEqual([]);

    const joined = await Promise.all(opened.map((response, i) =>
      exchange(app, { ticket: ticketOf(i + 1), resume_token: response.body.resume_token })));
    for (const response of joined) {
      expect(response.status, response.text).toBe(200);
      expect(response.body.url).toBe(R1_ENV.url);
      expect(typeof response.body.livekit_token).toBe('string');
    }
    // Five interviewers, one per room, each on its own machine.
    expect(h.gate.dispatch).toHaveBeenCalledTimes(5);
    const dispatchedRooms = h.gate.dispatch.mock.calls.map((c: any[]) => c[0].roomName);
    expect(new Set(dispatchedRooms).size).toBe(5);
    for (const b of h.tables.r1_meet_bookings!) expect(dispatchedRooms).toContain(`screening-${b.session_id}`);
    expect(h.gate.ensureReadyWorker).toHaveBeenCalledTimes(5);
    // Not one request of the ten was throttled.
    expect([...opened, ...joined].some((r) => r.status === 429)).toBe(false);
  });

  it('a sixth Meet interview starting with them is refused r1_busy: the limit, not the rate limit', async () => {
    const { h, app } = fiveAtOnce(6);
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => exchange(app, { ticket: ticketOf(n) })));
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses).toEqual([202, 202, 202, 202, 202, 409]);
    const busy = answers.find((a) => a.status === 409)!;
    expect(busy.body).toEqual({ error: 'r1_busy' });
    expect(liveSessions(h)).toHaveLength(5);
    expect(refusals().map((line) => line.error_type)).toEqual(['r1_in_flight']);
    // What staff then see (report only): the refused booking's ticket is spent and no session is bound.
    // (Its bridge_check, 45 s after the claim, re-arms a fresh ticket, at most 5 arms in all, then gives up.)
    const refused = h.tables.r1_meet_bookings!.find((b: Row) => b.session_id === null)!;
    expect(refused.status).toBe('in_call');
    expect(refused.ticket_claimed_at).not.toBeNull();
  });
});

// ── 3. The per-address rate limits, five bridge pages behind one address ───────────────────────

describe('3. five bridge pages behind one address are never throttled (production bucket sizes)', () => {
  const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the bucket sizes used here are the deployed ones', () => {
    const fly = read('../../fly.toml');
    expect(fly).toContain('RATE_LIMIT_IP = "300"');
    expect(fly).toContain('RATE_LIMIT_WINDOW_SEC = "60"');
    expect([R1_CANDIDATE_LIMIT, R1_MEET_EXCHANGE_LIMIT, R1_MEET_TILE_REPORT_LIMIT]).toEqual([60, 12, 12]);
    // The bridge page's own schedule (app/web/src/lib/r1/r1-meet.ts and r1-meet-tile-report.ts).
    const meet = read('../../../web/src/lib/r1/r1-meet.ts');
    expect(meet).toContain('export const R1_MEET_EXCHANGE_MAX_CALLS = 10;');
    expect(meet).toContain('3_000, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 30_000, 30_000,');
    const tile = read('../../../web/src/lib/r1/r1-meet-tile-report.ts');
    expect(tile).toContain('export const R1_MEET_TILE_REPORT_FIRST_MS = 15_000;');
    expect(tile).toContain('export const R1_MEET_TILE_REPORT_MIN_GAP_MS = 10_000;');
  });

  it('worst case for 5 minutes: every exchange call a 202 (10 calls), a tile report every 10 s from 15 s', async () => {
    const app = express();
    app.use(createRateLimitMiddleware({ config: { limit: 300, windowSec: 60, maxKeys: 100_000 }, prefix: 'global:ip:', useUserKey: false }));
    app.use('/api/r1', createR1RateLimit(60));
    app.post('/api/r1/meet/exchange', express.json({ limit: '4kb' }), createR1MeetExchangeRateLimit(60),
      (_req, res) => { res.status(202).json({ status: 'preparing' }); });
    app.post('/api/r1/meet/tile-report', express.json({ limit: '2kb' }), createR1MeetTileReportRateLimit(60),
      (_req, res) => { res.status(204).end(); });

    // Cumulative offsets of the page's ten exchange calls, and 30 tile reports (the page's cap).
    const waits = [0, 3_000, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 30_000, 30_000];
    const exchangeAt = waits.map((_, i) => waits.slice(0, i + 1).reduce((a, b) => a + b, 0));
    const tileAt = Array.from({ length: 30 }, (_, i) => 15_000 + i * 10_000);
    const events: { at: number; path: string; ticket: string }[] = [];
    for (let n = 1; n <= 5; n++) {
      for (const at of exchangeAt) events.push({ at, path: '/api/r1/meet/exchange', ticket: ticketOf(n) });
      for (const at of tileAt) events.push({ at, path: '/api/r1/meet/tile-report', ticket: ticketOf(n) });
    }
    events.sort((a, b) => a.at - b.at);
    const start = Date.parse('2030-01-01T05:58:00.000Z');
    const statuses: number[] = [];
    for (const event of events) {
      vi.setSystemTime(start + event.at);
      const response = await request(app).post(event.path).send({ ticket: event.ticket });
      statuses.push(response.status);
    }
    expect(events).toHaveLength(5 * 40);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
  });
});
