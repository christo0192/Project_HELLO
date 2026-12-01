/**
 * M035 S06 T6: the cross-slice privacy proof for Lexy's public booking link, through the REAL
 * application (createApp, the booking ports injected through `r1BookDeps` on the deterministic
 * booking world) and the real S05 calendar job.
 *
 * What the candidate types (name, email, phone) is held in memory for matching only. This suite
 * types values that are DISTINCT from what Ashby and our database hold, in a raw form (spacing, case,
 * punctuation) that differs from their normalised form, then drives the whole path: on-the-spot
 * import, book, S05 invite, replay, resubmit, manage read, re-consent, move, S05 move update, cancel
 * with withdrawal. It scans every surface that outlives the request or leaves the process:
 *  - every HTTP answer (status, headers, body);
 *  - every logger argument and every rendered log line, plus anything written to the console or
 *    stdout while the requests ran;
 *  - every audit entry, queued job, persisted fake row (consent proof included) and every database
 *    call other than the local lookup;
 *  - every Google and Recall request, and every Ashby request other than candidate.search.
 * The ONLY allowed places for a typed value are the two sanctioned lookups, and only normalised: the
 * read-only local lookup RPC body and the candidate.search POST body. Throttle rows hold keyed
 * digests only. The typed name appears nowhere at all.
 *
 * It also proves: the HTTP Calendar insert has no attendee and sends nothing; the S05 invite's only
 * attendee is the on-file Ashby email; a replay or a resubmit creates and sends nothing again; vendor
 * and driver errors that carry the typed values never reach an answer or a log line; and every
 * semantic not_found is byte-identical (status, body, headers except Date) under a controlled
 * clock, rate and correlation state, each at least 2000 ms after the request start.
 *
 * WHAT IT DOES NOT PROMISE. The 2000 ms is a MINIMUM: a slow vendor answer above it is not padded
 * further, so the answer time is not constant (the last test shows it). Full non-enumerability is
 * not claimed. Synthetic data only; the network tripwire stays at zero hits.
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ touched: [] as string[] }));
vi.mock('../lib/supabase.js', () => ({
  // The booking ports come from the world: the production client must never be reached here.
  supabase: {
    from: (table: string) => { mocks.touched.push(`from:${table}`); throw new Error('privacy: database touched'); },
    rpc: (fn: string) => { mocks.touched.push(`rpc:${fn}`); throw new Error('privacy: database touched'); },
    storage: { from: () => { mocks.touched.push('storage'); throw new Error('privacy: storage touched'); } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

process.env.RATE_LIMIT_IP = '100000';
process.env.RATE_LIMIT_DEFAULT = '100000';

import { createApp } from '../app.js';
import { GOOGLE_CALENDAR_EVENTS_URL } from '../integrations/google/http.js';
import { createLogger } from '../lib/logger.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { runR1MeetCalendarSync } from '../lib/r1/meet/calendar-sync.js';
import { r1MeetJobMeta } from '../lib/r1/meet/jobs.js';
import type { R1MeetFlowDeps, R1MeetLog, R1MeetLogMeta } from '../lib/r1/meet/recall-actions.js';
import { normalizePublicEmail, normalizePublicPhone } from '../lib/r1/meet/public/normalize.js';
import { mintR1MeetGridToken, r1MeetManageTokenDigest } from '../lib/r1/meet/public/tokens.js';
import type { R1BookRouterDeps } from '../routes/r1-book.js';
import { createR1MeetPublicBookingWorld, type R1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const ORIGIN = 'http://localhost:5173';
const CORRELATION = '7d8e9f10-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const EVENTS = new URL(GOOGLE_CALENDAR_EVENTS_URL).pathname;
const LOCAL_ROWS = 'r1_meet_public_local_rows';
const THROTTLE = 'r1_meet_public_throttle_hit';

/** What the visitor types: the world's typed identity, in a raw form that normalises to it. */
const RAW = { name: 'Typed Visitor Marker', email: '  Typed-Visitor@EXAMPLE.invalid ', phone: '+91 98765-43210' };

let fetchHits = 0;
let restoreFetch: (() => void) | null = null;
const restores: (() => void)[] = [];

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  fetchHits = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => { fetchHits++; throw new Error('privacy: network forbidden'); }) as typeof fetch;
  restoreFetch = () => { globalThis.fetch = previous; };
  vi.stubEnv('TRUSTED_PROXY', '');
});
afterEach(() => {
  restores.splice(0).forEach((restore) => restore());
  restoreFetch?.();
  vi.unstubAllEnvs();
  expect(fetchHits).toBe(0);
  expect(mocks.touched).toEqual([]);
});

/** Everything written anywhere while a test runs: logger metadata, rendered lines, console, stdout. */
function capture() {
  const metas: R1MeetLogMeta[] = [];
  const lines: string[] = [];
  const consoleLines: string[] = [];
  const logger = createLogger('r1-meet', {
    writer: (line) => { lines.push(line); },
    clock: () => '2030-01-01T00:00:00.000Z',
    correlationIdGetter: () => null,
  });
  const log: R1MeetLog = Object.freeze({
    info: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.info('unknown_event', meta); },
    warn: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.warn('unknown_event', meta); },
    error: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.error('unknown_event', meta); },
  });
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleLines.push(inspect(args, { depth: null })); });
    restores.push(() => spy.mockRestore());
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    stream.write = ((chunk: unknown) => { consoleLines.push(String(chunk)); return true; }) as typeof stream.write;
    restores.push(() => { stream.write = original; });
  }
  return { log, metas, lines, consoleLines };
}

function setup() {
  // The production vendor-client loggers write into the same capture as the route's own log.
  const out = capture();
  const w = createR1MeetPublicBookingWorld({ vendorLog: out.log });
  const audits: unknown[] = [];
  const bookingId = fixtureId();
  let on = true;
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => (on ? w.publicConfig : null), now: w.now, monotonicNow: w.monotonicNow,
    sleep: w.sleep, log: out.log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall,
    enqueue: w.enqueue, randomUuid: () => bookingId,
  };
  const app = createApp({
    nodeEnv: 'test',
    webOrigin: ORIGIN,
    authDeps: { getUser: (async () => ({ data: { user: null }, error: { message: 'no' } })) as never },
    auditSinkOverride: async (entry: unknown) => { audits.push(structuredClone(entry)); },
    r1BookDeps: deps,
  });
  const answers: unknown[] = [];
  const post = async (path: string, body: unknown, agent = 'privacy-browser/1.0') => {
    const response = await request(app).post(path).set('Origin', ORIGIN).set('User-Agent', agent).send(body as object);
    answers.push({ status: response.status, headers: response.headers, body: response.body, text: response.text });
    return response;
  };
  const typedBody = () => ({ ...w.bookBody(), name: RAW.name, email: RAW.email, phone: RAW.phone });
  const grid = () => mintR1MeetGridToken(w.now() - 3500, w.source)!;
  return { w, out, audits, bookingId, app, post, answers, typedBody, grid, off: () => { on = false; } };
}
type Setup = ReturnType<typeof setup>;

/** The S05 runtime deps (as the manage suite builds them), logging through the same capture. */
function flowOf(w: R1MeetPublicBookingWorld, log: R1MeetLog): R1MeetFlowDeps {
  return { store: w.runtime, recall: w.recall, enqueue: w.enqueue, now: w.now, log, ticketSource: w.source,
    config: { dailyBotCap: 20, botNameOverride: null, armAtCreate: false, bridgePageUrl: 'https://world.example.invalid/candidate/r1/meet',
      recallRealtimeWebhookUrl: 'https://world.example.invalid/api/webhooks/recall/realtime', recall: { googleLoginGroupId: null },
      serviceUserId: w.staffId, multiHumanPolicy: 'observe' },
    calendar: { store: w.calendar, google: () => ({ ...w.google, meetMode: 'calendar' }), ashby: () => w.ashby, publicConfig: () => w.publicConfig } };
}

/** Every typed marker, raw and normalised, plus fragments a partial copy would still carry. */
function typedMarkers(w: R1MeetPublicBookingWorld): string[] {
  return [RAW.name, RAW.email, RAW.email.trim(), RAW.phone, w.typed.name, w.typed.email, w.typed.phone, '9876543210', 'Typed-Visitor', 'typed-visitor'];
}

/**
 * Everything that outlived a request or left the process, except the two sanctioned lookups.
 * `google: false` leaves out the Google requests (the S05 invite legitimately carries the manage link).
 */
function surfaces(h: Setup, options: { google?: boolean } = {}): string {
  const { w } = h;
  return inspect({
    answers: h.answers,
    metas: h.out.metas,
    lines: h.out.lines,
    console: h.out.consoleLines,
    audits: [h.audits, w.audits],
    queue: w.queue,
    tables: w.db.tables,
    dbCalls: w.db.calls.filter((call) => call.name !== LOCAL_ROWS),
    ashby: w.ashbyCalls.filter((call) => call.operation !== 'candidate.search'),
    google: options.google === false ? [] : w.googleFake.calls,
    recall: w.recallFake.calls,
    timeline: w.timeline,
  }, { depth: null, maxArrayLength: null, maxStringLength: null });
}

function expectNoTypedValue(h: Setup): void {
  const text = surfaces(h);
  for (const marker of typedMarkers(h.w)) expect(text, marker).not.toContain(marker);
}

/** The sanctioned exceptions: normalised typed identity in the two lookup bodies, digests in throttles. */
function expectSanctionedLookupsOnly(h: Setup): void {
  const { w } = h;
  const local = w.db.calls.filter((call) => call.name === LOCAL_ROWS);
  expect(local.length).toBeGreaterThan(0);
  for (const call of local) {
    // The duplicates release asks by the typed email ONLY, and by the typed phone ONLY as the fallback.
    expect([{ p_email: w.typed.email, p_phone: null }, { p_email: null, p_phone: w.typed.phone }])
      .toContainEqual({ p_email: call.args!.p_email, p_phone: call.args!.p_phone });
    expect(Object.keys(call.args!).sort()).toEqual(['p_email', 'p_limit', 'p_phone']);
  }
  for (const call of w.ashbyCalls.filter((c) => c.operation === 'candidate.search')) {
    expect(Object.keys(call.body).sort()).toEqual(['email', 'limit']);
    expect(call.body.email).toBe(w.typed.email);
  }
  const lookups = inspect([local, w.ashbyCalls.filter((c) => c.operation === 'candidate.search')], { depth: null });
  for (const marker of [RAW.name, RAW.email, RAW.email.trim(), RAW.phone, 'Typed-Visitor']) expect(lookups, marker).not.toContain(marker);
  // Throttle keys and rows: keyed digests only.
  for (const call of w.db.calls.filter((c) => c.name === THROTTLE)) {
    for (const key of call.args!.p_keys as string[]) expect(key).toMatch(/^[a-f0-9]{64}$/);
  }
  for (const row of w.db.tables.r1_meet_public_throttle) expect(row.key_digest).toMatch(/^[a-f0-9]{64}$/);
}

const sends = (w: R1MeetPublicBookingWorld) => w.googleFake.calls.filter((c) => c.method !== 'GET' && c.query.sendUpdates === 'all');
const tokenFrom = (body: unknown) => /#m=([A-Za-z0-9_-]{43})/.exec((body as { description: string }).description)![1]!;
const counts = (w: R1MeetPublicBookingWorld) => ({
  bookings: w.db.tables.r1_meet_bookings.length, rounds: w.db.tables.interview_rounds.length,
  consents: w.db.tables.interview_round_consents.length, jobs: w.db.tables.job_queue.length,
  candidates: w.db.tables.candidates.length, links: w.db.tables.ashby_application_links.length,
  google: w.googleFake.calls.length,
});

describe('typed values never leave matching: the whole public path', () => {
  it('import, book, S05 invite, replay, resubmit, manage, consent, move, S05 move, cancel and withdraw', async () => {
    const h = setup();
    const { w } = h;
    expect(normalizePublicEmail(RAW.email)).toBe(w.typed.email);
    expect(normalizePublicPhone(RAW.phone)).toBe(w.typed.phone);
    // Distinct identities: what Ashby and our database hold is not what the visitor typed.
    expect(w.onFile.email).not.toBe(w.typed.email); expect(w.onFile.phone).not.toBe(w.typed.phone);
    // An Ashby-only person: the application is imported on the spot (S12), from Ashby's values.
    w.db.tables.ashby_application_links.length = 0;

    const body = h.typedBody();
    const booked = await h.post('/api/r1/book', body);
    expect(booked.status).toBe(201);
    expect(booked.body).toEqual({ status: 'booked', start_at: body.slot_start, end_at: '2030-01-01T06:45:00.000Z' });
    expect(w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(true);
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(w.db.tables.r1_meet_bookings[0]!.id).toBe(h.bookingId);
    // The import shell carries Ashby's values, never the typed ones.
    const shell = w.db.tables.candidates.find((c) => c.id !== w.candidateId)!;
    expect(shell).toMatchObject({ name: w.onFile.name, email: w.onFile.email });

    // The HTTP Calendar insert: no attendee, nothing sent. No invite leaves during the request.
    const inserts = w.googleFake.calls.filter((c) => c.method === 'POST' && c.path === EVENTS);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.body).not.toHaveProperty('attendees');
    expect(inserts[0]!.query.sendUpdates).toBe('none');
    expect(sends(w)).toEqual([]);

    // S05 alone invites, only the on-file Ashby email; a rerun sends nothing again.
    const flow = flowOf(w, h.out.log);
    const meta = r1MeetJobMeta({ attempts: 1, maxAttempts: 10, createdAt: new Date(w.now()).toISOString() });
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'invite', bookingId: h.bookingId }, meta);
    expect(sends(w)).toHaveLength(1);
    const invite = sends(w)[0]!.body as { attendees: { email: string }[] };
    expect(invite.attendees.map((a) => a.email)).toEqual([w.onFile.email]);
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'invite', bookingId: h.bookingId }, meta);
    expect(sends(w)).toHaveLength(1);
    const token = tokenFrom(invite);

    // Replay (same request id): the same 201; a resubmit (new id): already_booked with no time.
    // Neither creates a row, a job or a Google call, nor sends anything.
    const before = counts(w);
    const replay = await h.post('/api/r1/book', body);
    expect(replay.status).toBe(201); expect(replay.body).toEqual(booked.body);
    const resubmit = await h.post('/api/r1/book', { ...h.typedBody(), grid_token: h.grid() });
    expect(resubmit.status).toBe(409); expect(resubmit.body).toEqual({ error: 'already_booked' });
    expect(counts(w)).toEqual(before);
    expect(sends(w)).toHaveLength(1);

    // The manage link: read, consent again, move; S05 rotates the token on the move send.
    const read = await h.post('/api/r1/book/manage', { token });
    expect(read.status).toBe(200);
    expect(Object.keys(read.body)).toEqual(['state', 'start_at', 'end_at', 'can_move', 'can_cancel', 'moves_left', 'consent_current']);
    const consent = { template_version: w.template.version, consents: [...w.template.required_consents], in_india: true };
    expect((await h.post('/api/r1/book/manage/consent', { token, consent })).status).toBe(200);
    const moved = await h.post('/api/r1/book/manage/move', { token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: h.grid() });
    expect(moved.status).toBe(200);
    expect(sends(w)).toHaveLength(1); // manage never calls Calendar synchronously
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'move', bookingId: h.bookingId }, meta);
    expect(sends(w)).toHaveLength(2);
    expect(sends(w)[1]!.body).not.toHaveProperty('attendees');
    const fresh = tokenFrom(sends(w)[1]!.body);
    expect(fresh).not.toBe(token);
    expect((await h.post('/api/r1/book/manage', { token })).status).toBe(404);
    const cancelled = await h.post('/api/r1/book/manage/cancel', { token: fresh, withdraw_consent: true });
    expect(cancelled.status).toBe(200); expect(cancelled.body).toEqual({ status: 'cancelled' });

    // Exactly one attendee write in the whole path, and it is the on-file email.
    const attendeeWrites = w.googleFake.calls.filter((c) => c.body && Object.hasOwn(c.body as object, 'attendees'));
    expect(attendeeWrites).toHaveLength(1);
    expect((attendeeWrites[0]!.body as { attendees: { email: string }[] }).attendees.map((a) => a.email)).toEqual([w.onFile.email]);

    // The consent proofs: minimised IP and the user agent only.
    for (const row of w.db.tables.interview_round_consents) {
      expect(Object.keys(row.proof).sort()).not.toContain('email');
      expect(row.proof.ip_prefix).toBe('127.0.0.0/24');
      expect(row.proof.user_agent).toBe('privacy-browser/1.0');
    }

    expectNoTypedValue(h);
    expectSanctionedLookupsOnly(h);
    // Positive controls: the scan does cover the S05 send, the persisted rows and the logs, and the
    // sanctioned lookup does carry the normalised typed values it is allowed to carry.
    const scanned = surfaces(h);
    expect(scanned).toContain(w.onFile.email);
    expect(scanned).toContain(h.bookingId);
    expect(scanned).toContain(w.template.version);
    expect(inspect(w.db.calls.filter((c) => c.name === LOCAL_ROWS))).toContain(w.typed.email);
    expect(h.out.lines).toHaveLength(h.out.metas.length);
    // No answer carries an id, the on-file email, a Meet or manage link, a token or a digest.
    const answered = inspect(h.answers, { depth: null });
    const row = w.db.booking(h.bookingId)!;
    for (const secret of [h.bookingId, row.round_id, row.candidate_id, w.onFile.email, w.onFile.phone, row.meet_url, token, fresh,
      r1MeetManageTokenDigest(token, w.source)!, r1MeetManageTokenDigest(fresh, w.source)!, '#m=']) {
      expect(answered, String(secret)).not.toContain(String(secret));
    }
    // S06-T6-1: the plaintext manage tokens (the bearer credential S05 minted into the invites) are in
    // no log, rendered line, console or stdout write, audit, queued job, persisted row, DB call,
    // Recall or Ashby request: only in the two Google invite sends that deliver them.
    const outsideGoogle = surfaces(h, { google: false });
    for (const secret of [token, fresh]) {
      expect(outsideGoogle, 'manage token').not.toContain(secret);
      expect(inspect(w.googleFake.calls, { depth: null, maxStringLength: null }), 'control: the invite carries it').toContain(secret);
    }
    // S06-T6-2: the vendor clients log through the production mappings into the same capture.
    expect(h.out.metas.some((m) => m.error_category === 'r1_meet_ashby_ok')).toBe(true);
    expect(h.out.metas.some((m) => typeof m.error_category === 'string' && m.error_category.startsWith('r1_meet_google_'))).toBe(true);
    // The logs are closed metadata only.
    for (const entry of h.out.metas) {
      for (const key of Object.keys(entry)) expect(['error_category', 'error_type', 'http_status'], key).toContain(key);
    }
  });

  it('a local match (typed phone on file under another email) also keeps the typed values to the lookups', async () => {
    const h = setup();
    const { w } = h;
    // The local person is found by the typed phone; their own email stays the on-file one.
    w.db.tables.candidates[0]!.phone_e164 = w.typed.phone;
    const response = await h.post('/api/r1/book', h.typedBody());
    expect(response.status).toBe(201);
    // The phone-only local match confirms the typed email through candidate.search, normalised.
    const text = surfaces(h);
    for (const marker of [RAW.name, RAW.email, RAW.email.trim(), RAW.phone, w.typed.email, 'Typed-Visitor', 'typed-visitor']) {
      expect(text, marker).not.toContain(marker);
    }
    // The typed phone is now the local row's own stored value (seeded above), so it is not scanned
    // there; it is absent from every booking, consent, job, log, answer and vendor request.
    const outside = inspect([h.answers, h.out.metas, h.out.lines, h.out.consoleLines, h.audits, w.queue,
      w.db.tables.r1_meet_bookings, w.db.tables.interview_round_consents, w.db.tables.interview_rounds, w.db.tables.job_queue,
      w.googleFake.calls, w.ashbyCalls.filter((c) => c.operation !== 'candidate.search'),
      w.db.calls.filter((c) => c.name !== LOCAL_ROWS)], { depth: null });
    expect(outside).not.toContain(w.typed.phone);
    expect(outside).not.toContain('9876543210');
    expectSanctionedLookupsOnly(h);
  });
});

describe('vendor and driver errors carrying the typed values never reach an answer or a log', () => {
  const hostile = () => `${RAW.name} ${RAW.email} ${RAW.phone} ${normalizePublicEmail(RAW.email)} <script>alert(1)</script>`;
  const CASES: Array<[string, (w: R1MeetPublicBookingWorld) => void]> = [
    ['Ashby candidate.search throws', (w) => w.scriptAshby('candidate.search', new Error(hostile()))],
    ['Ashby application.info throws', (w) => w.scriptAshby('application.info', new Error(hostile()))],
    ['Ashby candidate.info throws', (w) => w.scriptAshby('candidate.info', new Error(hostile()))],
    ['the throttle driver fails', (w) => w.scriptRpc(THROTTLE, { data: null, error: { code: '08006', message: hostile() } })],
    ['the capacity read throws', (w) => w.scriptRpc('r1_meet_public_capacity', new Error(hostile()))],
    ['the local lookup driver fails', (w) => w.scriptRpc(LOCAL_ROWS, { data: null, error: { code: '42P01', message: hostile() } })],
    ['the precheck throws', (w) => w.scriptRpc('r1_meet_public_precheck', new Error(hostile()))],
    ['the Calendar insert throws', (w) => w.scriptGoogle('POST', EVENTS, new Error(hostile()))],
    ['the commit throws (uncertain)', (w) => w.scriptRpc('r1_meet_create_round_from_public', new Error(hostile()))],
  ];

  it.each(CASES)('%s: closed 503 (504 when the commit is uncertain), closed log lines, no typed value anywhere', async (_label, script) => {
    const h = setup();
    script(h.w);
    const response = await h.post('/api/r1/book', h.typedBody());
    expect(response.status).toBe(_label.includes('(uncertain)') ? 504 : 503);
    expect(response.body).toEqual({ error: 'temporarily_unavailable' });
    expect(response.headers['retry-after']).toBe('60');
    expect(h.w.db.tables.r1_meet_bookings).toEqual([]);
    const text = surfaces(h);
    for (const marker of typedMarkers(h.w)) expect(text, marker).not.toContain(marker);
    expect(text).not.toContain('<script>');
    for (const entry of h.out.metas) {
      for (const key of Object.keys(entry)) expect(['error_category', 'error_type', 'http_status'], key).toContain(key);
    }
    // Every logged meta was rendered as a line (the rendered surface was scanned too).
    expect(h.out.lines).toHaveLength(h.out.metas.length);
    if (_label.startsWith('Ashby')) {
      expect(h.out.metas.map((m) => m.error_category)).toContain('r1_meet_public_ashby_unavailable');
    }
  });
});

describe('one indistinguishable not_found, at least 2000 ms after the request start', () => {
  type Cause = (h: Setup) => Promise<[string, unknown]> | [string, unknown];
  const person = (w: R1MeetPublicBookingWorld) => w.people.get(w.personId) as Record<string, unknown>;
  const application = (w: R1MeetPublicBookingWorld) => w.applications.get(w.applicationId) as Record<string, unknown>;
  const manageToken = async (h: Setup) => (await h.w.seedManaged()).token;
  const CAUSES: Array<[string, Cause]> = [
    ['the honeypot', (h) => ['/api/r1/book', { ...h.typedBody(), website: 'filled' }]],
    ['a grid token younger than 3 s', (h) => ['/api/r1/book', { ...h.typedBody(), grid_token: mintR1MeetGridToken(h.w.now() - 1000, h.w.source) }]],
    ['no match in Ashby', (h) => { h.w.scriptAshby('candidate.search', []); return ['/api/r1/book', h.typedBody()]; }],
    ['an unmapped job', (h) => { h.w.db.tables.ashby_job_mappings[0]!.status = 'disabled'; return ['/api/r1/book', h.typedBody()]; }],
    ['an unmapped job, Ashby only (no import)', (h) => {
      h.w.db.tables.ashby_application_links.length = 0; h.w.db.tables.ashby_job_mappings[0]!.status = 'disabled';
      return ['/api/r1/book', h.typedBody()];
    }],
    ['a terminal application', (h) => { h.w.db.tables.ashby_application_links[0]!.terminal_state = 'archived'; return ['/api/r1/book', h.typedBody()]; }],
    ['a DSAR hold', (h) => {
      h.w.db.tables.data_subject_requests.push({ candidate_id: h.w.candidateId, request_type: 'restrict', request_status: 'fulfilled' });
      return ['/api/r1/book', h.typedBody()];
    }],
    ['a decision-blocked candidate', (h) => {
      h.w.db.tables.candidates[0]!.decision_use_blocked_at = new Date(h.w.now()).toISOString(); return ['/api/r1/book', h.typedBody()];
    }],
    ['a completed R1', (h) => {
      h.w.db.addRound({ candidate_id: h.w.candidateId, channel: 'browser', status: 'completed' }); return ['/api/r1/book', h.typedBody()];
    }],
    ['an active phone screening', (h) => { h.w.db.settings.phoneBlock = 'phone_engagement_active'; return ['/api/r1/book', h.typedBody()]; }],
    ['an application that is not Active', (h) => { application(h.w).status = 'Hired'; return ['/api/r1/book', h.typedBody()]; }],
    ['doNotContact', (h) => { person(h.w).doNotContact = true; return ['/api/r1/book', h.typedBody()]; }],
    ['a fraud flag', (h) => { person(h.w).fraudStatus = 'Unsure'; return ['/api/r1/book', h.typedBody()]; }],
    ['no on-file email', (h) => {
      person(h.w).primaryEmailAddress = null; h.w.db.tables.candidates[0]!.email = null; return ['/api/r1/book', h.typedBody()];
    }],
    ['an unknown manage token', () => ['/api/r1/book/manage', { token: 'P'.repeat(43) }]],
    ['an expired manage token (slot ended)', async (h) => {
      const token = await manageToken(h); const row = h.w.db.tables.r1_meet_bookings[0]!;
      h.w.advance(Date.parse(row.end_at) - h.w.now()); return ['/api/r1/book/manage', { token }];
    }],
    ['a rotated manage token', async (h) => {
      const token = await manageToken(h);
      h.w.db.tables.r1_meet_bookings[0]!.manage_token_digest = r1MeetManageTokenDigest('Q'.repeat(43), h.w.source);
      return ['/api/r1/book/manage', { token }];
    }],
    ['a booking HR cancelled', async (h) => {
      const token = await manageToken(h);
      Object.assign(h.w.db.tables.r1_meet_bookings[0]!, { status: 'cancelled', reason: 'cancelled', recall_bot_id: null });
      return ['/api/r1/book/manage', { token }];
    }],
    ['move: an unknown token', (h) => ['/api/r1/book/manage/move', { token: 'R'.repeat(43), slot_start: '2030-01-01T06:30:00.000Z', grid_token: h.grid() }]],
    ['move: a grid token younger than 3 s', async (h) => {
      const token = await manageToken(h);
      return ['/api/r1/book/manage/move', { token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: mintR1MeetGridToken(h.w.now(), h.w.source) }];
    }],
    ['cancel: the slot ended', async (h) => {
      const token = await manageToken(h); const row = h.w.db.tables.r1_meet_bookings[0]!;
      h.w.advance(Date.parse(row.end_at) - h.w.now()); return ['/api/r1/book/manage/cancel', { token, withdraw_consent: false }];
    }],
    ['consent: an unknown token', (h) => ['/api/r1/book/manage/consent', { token: 'S'.repeat(43),
      consent: { template_version: h.w.template.version, consents: [...h.w.template.required_consents], in_india: true } }]],
  ];

  it('every cause answers the same status, body and headers, each after the 2000 ms floor', async () => {
    const answers: Array<{ cause: string; status: number; body: unknown; text: string; headers: Record<string, unknown>; elapsed: number }> = [];
    for (const [cause, prepare] of CAUSES) {
      // The same rate and correlation state for every cause: a fresh limiter store, the same id.
      setRateLimitStore(new MemoryRateLimitStore());
      const h = setup();
      const [path, body] = await prepare(h);
      const start = h.w.monotonicNow();
      const response = await request(h.app).post(path).set('Origin', ORIGIN).set('X-Correlation-ID', CORRELATION)
        .set('User-Agent', 'privacy-browser/1.0').send(body as object);
      const { date: _date, ...headers } = response.headers;
      answers.push({ cause, status: response.status, body: response.body, text: response.text, headers, elapsed: h.w.monotonicNow() - start });
      h.answers.push(response.body);
      expectNoTypedValue(h);
      restores.splice(0).forEach((restore) => restore());
    }
    for (const answer of answers) {
      expect(answer.status, answer.cause).toBe(404);
      expect(answer.text, answer.cause).toBe('{"error":"not_found"}');
      expect(answer.headers, answer.cause).toEqual(answers[0]!.headers);
      expect(answer.elapsed, answer.cause).toBeGreaterThanOrEqual(2000);
    }
    expect(answers[0]!.headers['cache-control']).toBe('no-store');
    expect(answers[0]!.headers['x-correlation-id']).toBe(CORRELATION);
    expect(answers[0]!.headers['retry-after']).toBeUndefined();
    expect(answers).toHaveLength(CAUSES.length);
  });

  it('already_booked shares the floor and carries no time or detail', async () => {
    const h = setup();
    expect((await h.post('/api/r1/book', h.typedBody())).status).toBe(201);
    const start = h.w.monotonicNow();
    const again = await h.post('/api/r1/book', { ...h.typedBody(), grid_token: h.grid() });
    expect(again.status).toBe(409);
    expect(again.text).toBe('{"error":"already_booked"}');
    expect(h.w.monotonicNow() - start).toBeGreaterThanOrEqual(2000);
    expect(again.headers['retry-after']).toBeUndefined();
  });

  it('the floor is a MINIMUM: a slow vendor answer above it is not padded further (residual timing)', async () => {
    const h = setup();
    // Ashby takes 2600 ms to find nobody: the answer comes at ~2600 ms with no extra sleep.
    h.w.scriptAshby('candidate.search', () => { h.w.advance(2600); return []; });
    const start = h.w.monotonicNow();
    const response = await h.post('/api/r1/book', h.typedBody());
    expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'not_found' });
    const elapsed = h.w.monotonicNow() - start;
    expect(elapsed).toBeGreaterThanOrEqual(2600);
    expect(h.w.sleeps).toEqual([]);
    // A fast refusal is padded up to exactly the floor.
    const fast = setup();
    const fastStart = fast.w.monotonicNow();
    expect((await fast.post('/api/r1/book', { ...fast.typedBody(), website: 'x' })).status).toBe(404);
    expect(fast.w.monotonicNow() - fastStart).toBe(2000);
    expect(fast.w.sleeps).toEqual([2000]);
  });
});
