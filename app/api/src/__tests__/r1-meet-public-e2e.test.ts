/**
 * M035 end-to-end: Lexy's ONE public booking link as whole candidate journeys, across slices.
 *
 * Every other suite tests one slice. This one chains them: the REAL application (createApp, with
 * the booking ports injected through `r1BookDeps` on the deterministic booking world), then the
 * jobs the commit RPC queued, run through the REAL `r1-meet` dispatcher and its REAL handlers:
 *  - `ensure_bot` (M034 bot flow) over the REAL Recall client and the Recall fake;
 *  - `calendar_sync` (S05) over the REAL Google client and the Google fake;
 *  - `ashby_booked_tag` (S11) over the REAL booked-tag store and the REAL tag port, whose Ashby
 *    client talks to the stateful tag fake (`createFakeAshbyTags`);
 *  - the `r1-sweep` tick (drain door (b) and S11's Meet-off catch-up) with Meet turned off.
 * Each journey asserts the HTTP answer, the rows, the queued jobs and, after the jobs ran, the
 * provider calls. One shared fake clock (epoch + monotonic) drives the routes and the jobs.
 *
 * Every database call goes through a recording proxy over the world's client (so every write
 * argument is captured for the privacy scan). The proxy also supplies `ilike` (case-insensitive
 * equality, no wildcards) which the in-memory fake lacks and the booked-tag store uses for an
 * Ashby candidate id; that is the only behaviour it adds.
 *
 * Synthetic data only (fixture ids, `.invalid` addresses, keys built at run time); the network
 * tripwire stays at zero hits and the production Supabase client is never reached.
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ touched: [] as string[] }));
vi.mock('../lib/supabase.js', () => ({
  // The booking ports come from the world: the production client must never be reached here.
  supabase: {
    from: (table: string) => { mocks.touched.push(`from:${table}`); throw new Error('e2e: database touched'); },
    rpc: (fn: string) => { mocks.touched.push(`rpc:${fn}`); throw new Error('e2e: database touched'); },
    storage: { from: () => { mocks.touched.push('storage'); throw new Error('e2e: storage touched'); } },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

process.env.RATE_LIMIT_IP = '100000';
process.env.RATE_LIMIT_DEFAULT = '100000';

import { createApp } from '../app.js';
import { GOOGLE_CALENDAR_EVENTS_URL } from '../integrations/google/http.js';
import type { QueueJob } from '../lib/queue/types.js';
import { createLogger } from '../lib/logger.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { R1_MEET_BOOKED_TAG_TITLE, createR1MeetAshbyTagPort } from '../lib/r1/meet/ashby-booked-tag-ashby.js';
import { createR1MeetBookedTagStore } from '../lib/r1/meet/ashby-booked-tag-store.js';
import { getR1MeetDrainConfig, R1_MEET_ENV_VARIABLES } from '../lib/r1/meet/config.js';
import { createR1MeetDispatcher } from '../lib/r1/meet/dispatcher.js';
import type { R1MeetJobSpec } from '../lib/r1/meet/jobs.js';
import { createR1MeetCalendarStore } from '../lib/r1/meet/public/calendar-store.js';
import { mintR1MeetGridToken, r1MeetManageTokenDigest } from '../lib/r1/meet/public/tokens.js';
import type { R1MeetFlowDeps, R1MeetLog, R1MeetLogMeta } from '../lib/r1/meet/recall-actions.js';
import { r1MeetPublicCreateBotIdempotencyKey } from '../lib/r1/meet/recall-bot.js';
import { createR1MeetSweepTick } from '../lib/r1/meet/runtime.js';
import { createR1MeetStore } from '../lib/r1/meet/runtime-store.js';
import { R1_BOOK_OPERATIONS, type R1BookRouterDeps } from '../routes/r1-book.js';
import { createFakeAshbyTags, fakeAshbyTagKey } from './support/r1-meet-ashby-tag-fake.js';
import { createR1MeetPublicBookingWorld, type R1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';
import { FAKE_RECALL_API_KEY } from './support/recall-fake.js';

const ORIGIN = 'http://localhost:5173';
const CORRELATION = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
const AGENT = 'e2e-browser/1.0';
const EVENTS = new URL(GOOGLE_CALENDAR_EVENTS_URL).pathname;
const LOCAL_ROWS = 'r1_meet_public_local_rows';
const MIN = 60_000;
/** The four keys of the shipped candidate notice (`lib/r1/consent-items.ts`). */
const FOUR_KEYS = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'] as const;
/** World clock starts 2030-01-01T03:00Z = 08:30 IST; grid starts 09:00-20:30 IST, 60 min notice. */
const SLOT = '2030-01-01T06:00:00.000Z'; // 11:30 IST
const SLOT_END = '2030-01-01T06:45:00.000Z';
const MOVE_SLOTS = ['2030-01-01T06:30:00.000Z', '2030-01-01T07:00:00.000Z', '2030-01-01T07:30:00.000Z', '2030-01-01T08:00:00.000Z'];
const NOT_FOUND = '{"error":"not_found"}';
const iso = (ms: number) => new Date(ms).toISOString();
const plus45 = (start: string) => iso(Date.parse(start) + 45 * MIN);

let fetchHits = 0;
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  mocks.touched.length = 0;
  setRateLimitStore(new MemoryRateLimitStore());
  fetchHits = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => { fetchHits++; throw new Error('e2e: network forbidden'); }) as typeof fetch;
  restoreFetch = () => { globalThis.fetch = previous; };
  vi.stubEnv('TRUSTED_PROXY', '');
});
afterEach(() => {
  restoreFetch?.();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(fetchHits).toBe(0);
  expect(mocks.touched).toEqual([]);
});

// ── The recording database proxy ───────────────────────────────────────────

interface DbOp { readonly kind: 'rpc' | 'from'; readonly name: string; readonly method?: string; readonly args: unknown }

/**
 * Every call on the world's client, with its arguments (structured clones). Builders stay the
 * world's own; `ilike` is added as case-insensitive equality (the store only sends wildcard-free ids).
 */
function recordingClient(inner: R1MeetPublicBookingWorld['client'], ops: DbOp[]) {
  const wrapQuery = (table: string, query: any): any => {
    const proxy: any = new Proxy(query, {
      get(target, property) {
        if (property === 'ilike') {
          return (column: string, pattern: string) => {
            ops.push({ kind: 'from', name: table, method: 'ilike', args: structuredClone([column, pattern]) });
            if (/[%_\\]/.test(pattern)) throw new Error('e2e: ilike wildcards are not modelled');
            // The fake's filter list is a plain runtime array (TypeScript-private only).
            target.filters.push((row: Record<string, unknown>) => typeof row[column] === 'string'
              && (row[column] as string).toLowerCase() === pattern.toLowerCase());
            return proxy;
          };
        }
        const member = Reflect.get(target, property, target);
        if (typeof member !== 'function') return member;
        if (property === 'then') return member.bind(target);
        return (...args: unknown[]) => {
          ops.push({ kind: 'from', name: table, method: String(property), args: structuredClone(args) });
          const result = member.apply(target, args);
          return result === target ? proxy : result;
        };
      },
    });
    return proxy;
  };
  return {
    from(table: string) { ops.push({ kind: 'from', name: table, args: [] }); return wrapQuery(table, inner.from(table)); },
    rpc(name: string, args: Record<string, unknown>) {
      ops.push({ kind: 'rpc', name, args: structuredClone(args) });
      return inner.rpc(name, args);
    },
  } as unknown as R1MeetPublicBookingWorld['client'];
}

// ── One journey: the app, the job runtime and every captured surface ───────

function journey() {
  const w = createR1MeetPublicBookingWorld();
  // The shipped notice has four required keys; the world's template is mutated in place (same row).
  w.template.required_consents = [...FOUR_KEYS];

  const metas: R1MeetLogMeta[] = [];
  const lines: string[] = [];
  const logger = createLogger('r1-meet', { writer: (line) => { lines.push(line); }, clock: () => '2030-01-01T00:00:00.000Z', correlationIdGetter: () => null });
  const log: R1MeetLog = Object.freeze({
    info: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.info('unknown_event', meta); },
    warn: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.warn('unknown_event', meta); },
    error: (meta: R1MeetLogMeta) => { metas.push(structuredClone(meta)); logger.error('unknown_event', meta); },
  });

  const ops: DbOp[] = [];
  const db = recordingClient(w.client, ops);
  const runtime = createR1MeetStore(db);
  const calendarStore = createR1MeetCalendarStore(db);
  const enqueued: R1MeetJobSpec[] = [];
  const enqueue = async (spec: R1MeetJobSpec, opts?: { scheduledAt?: string }) => {
    enqueued.push(structuredClone(spec));
    w.db.enqueue(spec, opts?.scheduledAt === undefined ? {} : { scheduledAt: opts.scheduledAt });
  };

  // The Ashby tag fake: Lexy's tag in the catalogue, the world's person and application known to it.
  const tags = createFakeAshbyTags();
  const lexyTagId = fixtureId();
  tags.catalogue.push({ id: fixtureId(), title: 'Referral', isArchived: false }, { id: lexyTagId, title: R1_MEET_BOOKED_TAG_TITLE, isArchived: false });
  tags.candidates.set(w.personId, []);
  tags.applications.set(w.applicationId, w.personId);
  const tagPort = createR1MeetAshbyTagPort({ apiKey: fakeAshbyTagKey(), log, transport: tags.transport, nowMs: w.now });

  let publicOn = true;
  let meetOn = true;
  const bookingIds: string[] = [];
  const audits: unknown[] = [];
  const deps: R1BookRouterDeps = {
    db: db as never, config: () => (publicOn && meetOn ? w.publicConfig : null), now: w.now, monotonicNow: w.monotonicNow,
    sleep: w.sleep, log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall, enqueue,
    randomUuid: () => { const id = fixtureId(); bookingIds.push(id); return id; },
  };
  const app = createApp({
    nodeEnv: 'test',
    webOrigin: ORIGIN,
    authDeps: { getUser: (async () => ({ data: { user: null }, error: { message: 'no' } })) as never },
    auditSinkOverride: async (entry: unknown) => { audits.push(structuredClone(entry)); },
    r1BookDeps: deps,
  });

  const calendar = { store: calendarStore, google: () => ({ ...w.google, meetMode: 'calendar' as const }), ashby: () => w.ashby, publicConfig: () => w.publicConfig };
  const ashbyTag = { store: createR1MeetBookedTagStore(db), ashbyActive: () => true, ashby: () => tagPort };
  const flow: R1MeetFlowDeps = {
    store: runtime, recall: w.recall, enqueue, now: w.now, log, ticketSource: w.source, sleep: w.sleep,
    config: { dailyBotCap: 20, botNameOverride: null, armAtCreate: false, bridgePageUrl: 'https://world.example.invalid/candidate/r1/meet',
      recallRealtimeWebhookUrl: 'https://world.example.invalid/api/webhooks/recall/realtime', recall: { googleLoginGroupId: null },
      serviceUserId: w.staffId, multiHumanPolicy: 'observe' },
    calendar, ashbyTag,
  };
  const dispatcher = createR1MeetDispatcher({ flowDeps: () => flow, active: () => meetOn });

  /** Run every due `r1-meet` job through the real dispatcher, in queue order, until none is due. */
  async function runJobs(max = 40): Promise<string[]> {
    const ran: string[] = [];
    for (let i = 0; i < max; i++) {
      const row = w.db.tables.job_queue.find((j) => j.name === 'r1-meet' && j.status === 'pending' && Date.parse(j.scheduled_at) <= w.now());
      if (!row) return ran;
      row.status = 'active';
      row.attempts += 1;
      const job: QueueJob<unknown> = { id: row.id, name: row.name, payload: structuredClone(row.payload), status: 'active',
        attempts: row.attempts, maxAttempts: row.max_attempts, priority: 0, scheduledAt: row.scheduled_at,
        createdAt: row.created_at, deferCount: row.defer_count ?? 0, ...(row.dedup_key ? { dedupKey: row.dedup_key } : {}) };
      const label = [row.payload.kind, row.payload.op].filter(Boolean).join(':');
      try {
        const result = await dispatcher.handle(job);
        if (result === undefined) { row.status = 'completed'; ran.push(`${label}=done`); }
        else {
          row.status = 'pending';
          row.defer_count = (row.defer_count ?? 0) + 1;
          row.scheduled_at = iso(w.now() + (result.delaySeconds ?? 60) * 1000);
          ran.push(`${label}=defer:${result.reasonCode}`);
        }
      } catch (error) {
        row.status = 'failed';
        ran.push(`${label}=failed:${(error as { code?: string }).code ?? 'unknown'}`);
      }
    }
    throw new Error('e2e: job loop did not settle');
  }

  const answers: unknown[] = [];
  const send = async (method: 'GET' | 'POST', path: string, body?: unknown, agent = AGENT) => {
    const call = method === 'GET' ? request(app).get(path) : request(app).post(path);
    const response = await call.set('Origin', ORIGIN).set('User-Agent', agent).set('X-Correlation-ID', CORRELATION).send(body as object);
    answers.push({ status: response.status, headers: response.headers, body: response.body, text: response.text });
    return response;
  };
  const post = (path: string, body: unknown) => send('POST', path, body);
  const grid = (ageMs = 3500) => mintR1MeetGridToken(w.now() - ageMs, w.source)!;
  const consent = (over: Record<string, unknown> = {}) => ({ template_version: w.template.version, consents: [...w.template.required_consents], in_india: true, ...over });
  const bookBody = (over: Record<string, unknown> = {}) => ({ request_id: fixtureId(), name: w.typed.name, email: w.typed.email,
    phone: w.typed.phone, slot_start: SLOT, grid_token: grid(), website: '', consent: consent(), ...over });

  const jobs = () => w.db.tables.job_queue.filter((j) => j.name === 'r1-meet');
  const pendingJobs = () => jobs().filter((j) => j.status === 'pending').map((j) => ({ ...j.payload }));
  const googleWrites = () => w.googleFake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/token'));
  const sends = () => w.googleFake.calls.filter((c) => c.method !== 'GET' && c.query.sendUpdates === 'all');
  const tokenOf = (call: { body: unknown }) => /#m=([A-Za-z0-9_-]{43})/.exec((call.body as { description: string }).description)![1]!;
  const tagWrites = () => tags.requests.filter((r) => r.path === '/candidate.addTag' || r.path === '/candidate.removeTag');
  // Alerts only: the closed refusal and choice lines of the duplicates release and the pool count
  // line of 0153 are not alerts.
  const alerts = () => metas.filter((m) => /^r1_meet_public_/.test(String(m.error_category))
    && !['r1_meet_public_refused', 'r1_meet_public_choice_offered', 'r1_meet_public_pool'].includes(String(m.error_category)))
    .map((m) => m.error_category);
  const refusals = () => metas.filter((m) => m.error_category === 'r1_meet_public_refused').map((m) => m.error_type);
  const recallCreates = () => w.recallFake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/bot/');

  return {
    w, app, deps, db, ops, runtime, flow, calendar, ashbyTag, dispatcher, tags, lexyTagId, metas, lines, audits, answers, enqueued, refusals,
    bookingIds, runJobs, send, post, grid, consent, bookBody, jobs, pendingJobs, googleWrites, sends, tokenOf, tagWrites, alerts, recallCreates,
    setPublic(on: boolean) { publicOn = on; },
    setMeet(on: boolean) { meetOn = on; },
  };
}
type Journey = ReturnType<typeof journey>;

/** A second, independent dashboard candidate (own Ashby person and application on the mapped job). */
function seedSecondCandidate(j: Journey) {
  const { w } = j;
  const candidateId = fixtureId(), applicationId = fixtureId(), personId = fixtureId();
  const email = 'second-person@example.invalid', phone = '+919000000002';
  w.db.seedCandidate({ id: candidateId, name: 'Second Person Marker', email, phone_e164: phone, decision_use_blocked_at: null });
  Object.assign(w.db.linkApplication(applicationId, candidateId), { id: fixtureId(), external_candidate_id: personId, job_mapping_id: w.mappingId });
  w.applications.set(applicationId, { id: applicationId, status: 'Active', candidate: { id: personId }, job: { id: 'world-job' } });
  w.people.set(personId, { id: personId, name: 'Second Person Marker', primaryEmailAddress: { value: email }, emailAddresses: [{ value: email }],
    phoneNumbers: [{ value: phone }], applicationIds: [applicationId], doNotContact: false, fraudStatus: null });
  j.tags.candidates.set(personId, []);
  j.tags.applications.set(applicationId, personId);
  return { candidateId, applicationId, personId, email, phone };
}

/** A live public booking of somebody else occupying one seat of `start`. */
function occupySeat(w: R1MeetPublicBookingWorld, start: string) {
  const round = w.db.addRound({ channel: 'meet', status: 'invited' });
  return w.db.seedPublicBooking({ round_id: round.id, status: 'pending', start_at: start, end_at: plus45(start), ashby_application_id: fixtureId() });
}

/** The local dashboard candidate is found by the typed phone; the typed email is an Ashby secondary address. */
function onDashboardByPhone(w: R1MeetPublicBookingWorld) {
  w.db.tables.candidates.find((c) => c.id === w.candidateId)!.phone_e164 = w.typed.phone;
}

/** Book, then run the three create jobs; answers the booking row and the first manage token. */
async function bookAndInvite(j: Journey, over: Record<string, unknown> = {}) {
  const booked = await j.post('/api/r1/book', j.bookBody(over));
  expect(booked.status, booked.text).toBe(201);
  const ran = await j.runJobs();
  expect(ran).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);
  const row = j.w.db.tables.r1_meet_bookings.find((b) => b.id === j.bookingIds.at(-1))!;
  const invite = j.sends().at(-1)!;
  return { booked, row, token: j.tokenOf(invite) };
}

// ── 1. Happy path ──────────────────────────────────────────────────────────

describe('1. happy path: a dashboard candidate books, and the three jobs reach Recall, Google and Ashby', () => {
  it('consent-template, slots, book (201 slot only), rows, three jobs, then one OPEN Meet invite, one tag, one bot', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    expect(w.typed.email).not.toBe(w.onFile.email);

    const notice = await j.send('GET', '/api/r1/book/consent-template');
    expect(notice.status).toBe(200);
    expect(notice.headers['cache-control']).toBe('no-store');
    expect(notice.body).toMatchObject({ version: w.template.version, locale: 'en-IN', required_consents: [...FOUR_KEYS] });
    expect(notice.body.consent_items.map((i: { type: string }) => i.type)).toEqual([...FOUR_KEYS]);
    expect(notice.body).not.toHaveProperty('id');

    const slots = await j.send('GET', '/api/r1/book/slots');
    expect(slots.status).toBe(200);
    expect(slots.body).toMatchObject({ timezone: 'Asia/Kolkata', slot_minutes: 45, fully_booked: false });
    expect(slots.body.grid_token).toMatch(/^g1\.\d{13}\.[A-Za-z0-9_-]{43}$/);
    const offered = slots.body.days.flatMap((d: { slots: unknown[] }) => d.slots) as { start_at: string; end_at: string; available: boolean }[];
    expect(offered.find((s) => s.start_at === SLOT)).toEqual({ start_at: SLOT, end_at: SLOT_END, available: true });
    for (const s of offered) expect(Object.keys(s).sort()).toEqual(['available', 'end_at', 'start_at']);
    expect(w.db.tables.r1_meet_bookings).toEqual([]);

    // The candidate reads the form for a few seconds, then submits with the grid's token.
    w.advance(4000);
    const body = j.bookBody({ grid_token: slots.body.grid_token });
    const booked = await j.post('/api/r1/book', body);
    expect(booked.status).toBe(201);
    expect(booked.text).toBe(JSON.stringify({ status: 'booked', start_at: SLOT, end_at: SLOT_END }));
    expect(booked.headers['cache-control']).toBe('no-store');

    // Rows: one round, one public booking, one candidate_web consent, nothing for anyone else.
    const bookingId = j.bookingIds[0]!;
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    const row = w.db.tables.r1_meet_bookings[0]!;
    expect(row).toMatchObject({ id: bookingId, source: 'public_page', status: 'pending', reason: 'eligible', candidate_id: w.candidateId,
      ashby_application_id: w.applicationId, public_request_id: body.request_id, start_at: SLOT, end_at: SLOT_END,
      google_calendar_event_id: bookingId.replace(/-/g, ''), calendar_state: 'created', ashby_interview_event_id: null, ashby_schedule_id: null });
    expect(w.db.tables.interview_rounds).toHaveLength(1);
    expect(w.db.tables.interview_rounds[0]).toMatchObject({ id: row.round_id, candidate_id: w.candidateId, channel: 'meet', status: 'invited' });
    expect(w.db.tables.interview_round_consents).toHaveLength(1);
    expect(w.db.tables.interview_round_consents[0]).toMatchObject({ round_id: row.round_id, method: 'candidate_web', template_id: w.template.id,
      consents: [...FOUR_KEYS], withdrawn_at: null,
      proof: { decision: 'granted', template_version: w.template.version, locale: 'en-IN', source: 'r1_public_booking', channel: 'meet',
        india_location_confirmed: true, ip_prefix: '127.0.0.0/24', user_agent: AGENT } });
    // The HTTP insert: Lexy's event with no attendee and nothing sent; the Meet URL is the event's.
    const inserts = w.googleFake.calls.filter((c) => c.method === 'POST' && c.path === EVENTS);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.body).not.toHaveProperty('attendees');
    expect(inserts[0]!.query.sendUpdates).toBe('none');
    expect(j.sends()).toEqual([]);
    const event = w.googleFake.events.get(row.google_calendar_event_id)!;
    expect(event.deleted).toBe(false);
    expect(row.meet_url).toBe(`https://meet.google.com/${event.conference!.code}`);
    expect(w.googleFake.spaces.get(event.conference!.spaceName)).toMatchObject({ accessType: 'OPEN', entryPointAccess: 'ALL' });

    // Exactly the three create jobs, ids only.
    expect(j.jobs().map((x) => ({ payload: x.payload, dedup: x.dedup_key, max: x.max_attempts }))).toEqual([
      { payload: { kind: 'ensure_bot', booking_id: bookingId }, dedup: `r1-meet:ensure-bot:${bookingId}`, max: 10 },
      { payload: { kind: 'calendar_sync', op: 'invite', booking_id: bookingId }, dedup: `r1-meet:calendar:${bookingId}:invite`, max: 10 },
      { payload: { kind: 'ashby_booked_tag', op: 'add', booking_id: bookingId }, dedup: `r1-meet:ashby-tag:${bookingId}:add`, max: 10 },
    ]);
    expect(j.recallCreates()).toEqual([]);
    expect(j.tagWrites()).toEqual([]);

    // Run them through the real dispatcher.
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);

    // Recall: one bot, under the public idempotency key, for this Meet.
    expect(j.recallCreates()).toHaveLength(1);
    const create = j.recallCreates()[0]!;
    expect(create.headers['idempotency-key']).toBe(r1MeetPublicCreateBotIdempotencyKey(bookingId, 0, 0));
    expect(create.headers['idempotency-key']).toMatch(new RegExp(`^r1-meet-pb-${bookingId}-v0-k0$`));
    expect((create.body as { meeting_url: unknown }).meeting_url).toBe(row.meet_url);
    expect(w.db.booking(bookingId)).toMatchObject({ status: 'bot_scheduled', calendar_state: 'invited' });
    expect(w.db.booking(bookingId)!.recall_bot_id).toEqual(expect.any(String));

    // Google: one send, ONLY the on-file (Ashby primary) email, the manage link once in the description.
    expect(j.sends()).toHaveLength(1);
    const invite = j.sends()[0]!;
    expect(invite.path).toBe(`${EVENTS}/${row.google_calendar_event_id}`);
    const sent = invite.body as { attendees: { email: string }[]; description: string };
    expect(sent.attendees.map((a) => a.email)).toEqual([w.onFile.email]);
    expect(JSON.stringify(invite)).not.toContain(w.typed.email);
    expect(sent.description.split('/book/manage#m=')).toHaveLength(2);
    const token = j.tokenOf(invite);
    expect(w.db.booking(bookingId)!.manage_token_digest).toBe(r1MeetManageTokenDigest(token, w.source));
    expect(w.googleFake.events.get(row.google_calendar_event_id)!.fields).toMatchObject({ attendees: [{ email: w.onFile.email }] });
    expect(w.googleFake.events.size).toBe(1);

    // Ashby: the tag "Lexy R1: Booked" added once, on the person.
    expect(j.tagWrites()).toHaveLength(1);
    expect(j.tagWrites()[0]).toMatchObject({ path: '/candidate.addTag', body: { candidateId: w.personId, tagId: j.lexyTagId } });
    expect(j.tags.candidates.get(w.personId)!.map((t) => t.title)).toEqual([R1_MEET_BOOKED_TAG_TITLE]);

    // Nothing else is due; a rerun of the queue changes nothing.
    expect(await j.runJobs()).toEqual([]);
    expect(j.sends()).toHaveLength(1);
    expect(j.tagWrites()).toHaveLength(1);
    expect(j.recallCreates()).toHaveLength(1);
    expect(j.alerts()).toEqual([]);
  });
});

// ── 2. On-the-spot import ──────────────────────────────────────────────────

describe('2. on-the-spot import from Ashby', () => {
  /** Ashby knows the person; our database knows nobody. */
  const ashbyOnly = (j: Journey) => {
    j.w.db.tables.ashby_application_links.length = 0;
    j.w.db.tables.candidates.length = 0;
  };

  it('an unknown typed email with exactly one Active application on an enabled mapped job: shell imported, then booked as in 1', async () => {
    const j = journey();
    const { w } = j;
    ashbyOnly(j);
    const response = await j.post('/api/r1/book', j.bookBody());
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ status: 'booked', start_at: SLOT, end_at: SLOT_END });

    // The shell: Ashby's values only, linked as a public-booking intake, no phone or resume work.
    expect(w.db.tables.candidates).toHaveLength(1);
    const shell = w.db.tables.candidates[0]!;
    expect(shell).toMatchObject({ name: w.onFile.name, email: w.onFile.email, phone_valid: false });
    expect(w.db.tables.ashby_application_links).toHaveLength(1);
    expect(w.db.tables.ashby_application_links[0]).toMatchObject({ candidate_id: shell.id, external_application_id: w.applicationId,
      external_candidate_id: w.personId, job_mapping_id: w.mappingId, intake_type: 'r1_public_booking', terminal_state: null });
    const importCalls = j.ops.filter((o) => o.kind === 'rpc' && o.name === 'r1_meet_public_import_person_application');
    expect(importCalls).toHaveLength(1);
    expect(importCalls[0]!.args).toMatchObject({ p_ashby_application_id: w.applicationId, p_ashby_candidate_id: w.personId,
      p_ashby_job_id: 'world-job', p_email: w.onFile.email });
    const touched = new Set(j.ops.map((o) => o.name));
    for (const name of touched) expect(name, name).not.toMatch(/phone_engagement|resume|ingestion|operation/);
    expect(new Set(w.ashbyCalls.map((c) => c.operation))).toEqual(new Set(['candidate.search', 'application.info', 'candidate.info']));
    expect(w.db.tables.job_queue.every((x) => x.name === 'r1-meet')).toBe(true);
    expect(j.pendingJobs().map((p) => p.kind)).toEqual(['ensure_bot', 'calendar_sync', 'ashby_booked_tag']);
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ candidate_id: shell.id, ashby_application_id: w.applicationId, source: 'public_page' });

    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);
    expect(j.sends()).toHaveLength(1);
    expect((j.sends()[0]!.body as { attendees: { email: string }[] }).attendees.map((a) => a.email)).toEqual([w.onFile.email]);
    expect(j.tagWrites().map((r) => r.body)).toEqual([{ candidateId: w.personId, tagId: j.lexyTagId }]);
    expect(j.recallCreates()).toHaveLength(1);
    expect(j.alerts()).toEqual([]);
  });

  // Production 2026-12-01: the job kept an archived (deleted) paused mapping from August beside the
  // live enabled one re-added that day (0109 allows any number of archived rows per job). The match
  // answered ambiguous; the archived row must be invisible to the whole journey instead.
  it('an archived mapping of the same job beside the live enabled one: imported onto the live mapping and booked', async () => {
    const j = journey();
    const { w } = j;
    ashbyOnly(j);
    const archivedId = fixtureId();
    // First in the table, so a "first row wins" reader would pick it.
    w.db.tables.ashby_job_mappings.unshift({ id: archivedId, provider: 'ashby', external_job_id: 'world-job', status: 'paused',
      archived_at: '2029-08-01T00:00:00.000Z' });
    const response = await j.post('/api/r1/book', j.bookBody());
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ status: 'booked', start_at: SLOT, end_at: SLOT_END });
    expect(w.db.tables.ashby_application_links).toHaveLength(1);
    expect(w.db.tables.ashby_application_links[0]).toMatchObject({ job_mapping_id: w.mappingId, intake_type: 'r1_public_booking' });
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(j.alerts()).toEqual([]);
  });

  const REFUSALS: Array<[string, (j: Journey) => void, string | null]> = [
    ['an unmapped job (mapping disabled)', (j) => { j.w.db.tables.ashby_job_mappings[0]!.status = 'disabled'; }, 'r1_meet_public_unmapped_job'],
    ['an archived mapping', (j) => { j.w.db.tables.ashby_job_mappings[0]!.archived_at = '2029-12-01T00:00:00.000Z'; }, 'r1_meet_public_unmapped_job'],
    ['only archived mappings of the job (two deleted rows, none live)', (j) => {
      const live = j.w.db.tables.ashby_job_mappings[0]!;
      Object.assign(live, { status: 'paused', archived_at: '2029-12-01T00:00:00.000Z' });
      j.w.db.tables.ashby_job_mappings.push({ id: fixtureId(), provider: 'ashby', external_job_id: 'world-job', status: 'paused',
        archived_at: '2029-08-01T00:00:00.000Z' });
    }, 'r1_meet_public_unmapped_job'],
    ['an archived mapping beside a live PAUSED one', (j) => {
      j.w.db.tables.ashby_job_mappings[0]!.status = 'paused';
      j.w.db.tables.ashby_job_mappings.push({ id: fixtureId(), provider: 'ashby', external_job_id: 'world-job', status: 'paused',
        archived_at: '2029-08-01T00:00:00.000Z' });
    }, 'r1_meet_public_unmapped_job'],
  ];

  it.each(REFUSALS)('%s: the uniform not_found, nothing imported or booked, and the contracted alert', async (_label, prepare, alert) => {
    const j = journey();
    ashbyOnly(j);
    prepare(j);
    const start = j.w.monotonicNow();
    const response = await j.post('/api/r1/book', j.bookBody());
    expect(response.status).toBe(404);
    expect(response.text).toBe(NOT_FOUND);
    expect(j.w.monotonicNow() - start).toBeGreaterThanOrEqual(2000);
    expect(j.w.db.tables.candidates).toEqual([]);
    expect(j.w.db.tables.ashby_application_links).toEqual([]);
    expect(j.w.db.tables.r1_meet_bookings).toEqual([]);
    expect(j.jobs()).toEqual([]);
    expect(j.ops.some((o) => o.name === 'r1_meet_public_import_person_application')).toBe(false);
    expect(j.w.googleFake.calls).toEqual([]);
    expect(j.alerts()).toEqual(alert === null ? [] : [alert]);
  });
});

// ── 2b. Duplicates never block (owner, 2026-12-01; migration 0151) ─────────

describe('2b. duplicates never block a booking', () => {
  const person = (j: Journey) => j.w.people.get(j.w.personId) as { applicationIds: string[]; emailAddresses: { value: string }[]; doNotContact: boolean; fraudStatus: string | null };
  /** A new Active application of the world person on the enabled world job, unknown to our database. */
  const newApplication = (j: Journey, job = 'world-job', title?: string) => {
    const id = fixtureId();
    j.w.applications.set(id, { id, status: 'Active', candidate: { id: j.w.personId }, job: title ? { id: job, title } : { id: job } });
    person(j).applicationIds.push(id); j.tags.applications.set(id, j.w.personId);
    return id;
  };
  const booked = (response: { status: number; text: string }) => expect(response.status, response.text).toBe(201);

  it('(1) owner case (i): the typed email is on a local row whose job is paused; Ashby has an Active application on an enabled job: booked', async () => {
    const j = journey(); const { w } = j;
    w.db.tables.candidates[0]!.email = w.typed.email;
    const paused = fixtureId();
    w.db.tables.ashby_job_mappings.push({ id: paused, provider: 'ashby', external_job_id: 'paused-job', status: 'paused', archived_at: null });
    w.db.tables.ashby_application_links[0]!.job_mapping_id = paused;
    (w.applications.get(w.applicationId) as Record<string, unknown>).job = { id: 'paused-job' };
    const fresh = newApplication(j);
    booked(await j.post('/api/r1/book', j.bookBody()));
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ ashby_application_id: fresh });
    expect(w.db.tables.ashby_application_links.find((l) => l.external_application_id === fresh)).toMatchObject({ intake_type: 'r1_public_booking' });
  });

  it('(2) owner case (ii): a new email Ashby knows + a phone on four local candidates of three Ashby people: booked on the email\'s person', async () => {
    const j = journey(); const { w } = j;
    for (let i = 0; i < 4; i++) {
      const c = fixtureId();
      w.db.seedCandidate({ id: c, name: `Tester ${i}`, email: `tester${i}@example.invalid`, phone_e164: w.typed.phone, decision_use_blocked_at: null });
      Object.assign(w.db.linkApplication(fixtureId(), c), { id: fixtureId(), external_candidate_id: i < 2 ? fixtureId() : fixtureId(), job_mapping_id: w.mappingId });
    }
    booked(await j.post('/api/r1/book', j.bookBody()));
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ candidate_id: w.candidateId, ashby_application_id: w.applicationId });
    expect(j.alerts()).toEqual([]);
  });

  it('(3) two Ashby records with the same email, one eligible application: booked', async () => {
    const j = journey(); const { w } = j;
    const dup = fixtureId(), dupApp = fixtureId();
    w.applications.set(dupApp, { id: dupApp, status: 'Archived', candidate: { id: dup }, job: { id: 'world-job' } });
    w.people.set(dup, { id: dup, name: 'Duplicate Record', primaryEmailAddress: { value: w.typed.email }, emailAddresses: [{ value: w.typed.email }],
      applicationIds: [dupApp], doNotContact: false, fraudStatus: null });
    booked(await j.post('/api/r1/book', j.bookBody()));
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ candidate_id: w.candidateId, ashby_application_id: w.applicationId });
    // The person check carried both records.
    const check = j.ops.find((o) => o.name === 'r1_meet_public_person_check')!;
    expect([...((check.args as Record<string, unknown>).p_ashby_candidate_ids as string[])].sort()).toEqual([dup, w.personId].sort());
  });

  it('(4) two Active applications on enabled jobs: 409 choose_application with two titles, the chosen one books, a second attempt is already_booked', async () => {
    const j = journey(); const { w } = j;
    const second = newApplication(j, 'world-job', 'Senior Sales Associate');
    const choose = await j.post('/api/r1/book', j.bookBody());
    expect(choose.status, choose.text).toBe(409);
    const body = choose.body as { error: string; options: { option: string; title: string }[] };
    expect(body.error).toBe('choose_application');
    expect(body.options.map((o) => o.title).sort()).toEqual(['Application 1', 'Senior Sales Associate'].sort());
    for (const id of [second, w.applicationId, w.personId]) expect(choose.text).not.toContain(id);
    expect(w.db.tables.r1_meet_bookings).toEqual([]);
    expect(j.ops.some((o) => o.name === 'r1_meet_public_import_person_application')).toBe(false);
    const option = body.options.find((o) => o.title === 'Senior Sales Associate')!.option;
    booked(await j.post('/api/r1/book', j.bookBody({ option })));
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ ashby_application_id: second });
    // One person, one live booking: the other application is refused as already booked.
    const other = body.options.find((o) => o.title === 'Application 1')!.option;
    const again = await j.post('/api/r1/book', j.bookBody({ option: other }));
    expect(again.status, again.text).toBe(409);
    expect(again.body).toEqual({ error: 'already_booked' });
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
  });

  it('(5) a forged or stale option is never a booking: the choice is offered again', async () => {
    const j = journey(); const { w } = j;
    newApplication(j);
    for (const option of ['o1.' + 'A'.repeat(43), 'not-an-option']) {
      const answer = await j.post('/api/r1/book', j.bookBody({ option }));
      expect(answer.status, answer.text).toBe(409);
      expect((answer.body as { error: string }).error).toBe('choose_application');
    }
    // An option minted for another email (another person) is not this person's.
    const stale = await j.post('/api/r1/book', j.bookBody());
    const option = (stale.body as { options: { option: string }[] }).options[0]!.option;
    w.advance(61 * 60 * 1000);
    const late = await j.post('/api/r1/book', j.bookBody({ option, grid_token: j.grid() }));
    expect(late.status, late.text).toBe(409);
    expect((late.body as { error: string }).error).toBe('choose_application');
    expect(w.db.tables.r1_meet_bookings).toEqual([]);
  });

  it.each(['do-not-contact', 'fraud', 'DSAR hold', 'completed R1'] as const)('(6) %s on ANOTHER pooled record refuses, with its closed code logged', async (mode) => {
    const j = journey(); const { w } = j;
    const dup = fixtureId();
    w.people.set(dup, { id: dup, name: 'Duplicate Record', primaryEmailAddress: { value: w.typed.email }, emailAddresses: [{ value: w.typed.email }],
      applicationIds: [], doNotContact: mode === 'do-not-contact', fraudStatus: mode === 'fraud' ? 'Fraudulent' : null });
    if (mode === 'DSAR hold' || mode === 'completed R1') {
      const c = fixtureId();
      w.db.seedCandidate({ id: c, name: 'Old Row', email: 'old-row@example.invalid', phone_e164: null, decision_use_blocked_at: null });
      Object.assign(w.db.linkApplication(fixtureId(), c, 'archived'), { id: fixtureId(), external_candidate_id: dup, job_mapping_id: w.mappingId });
      if (mode === 'DSAR hold') w.db.tables.data_subject_requests.push({ candidate_id: c, request_type: 'delete', request_status: 'pending' });
      else w.db.addRound({ candidate_id: c, channel: 'browser', status: 'completed' });
    }
    const answer = await j.post('/api/r1/book', j.bookBody());
    expect(answer.status, answer.text).toBe(404);
    expect(w.db.tables.r1_meet_bookings).toEqual([]);
    const code = { 'do-not-contact': 'do_not_contact', fraud: 'fraud_flag', 'DSAR hold': 'person_dsar_hold', 'completed R1': 'person_r1_completed' }[mode];
    expect(j.refusals()).toEqual([code]);
    for (const meta of j.metas) for (const value of Object.values(meta)) {
      for (const marker of [w.typed.email, w.typed.phone, w.typed.name, dup, w.personId]) expect(String(value)).not.toContain(marker);
    }
  });

  it('(7) an Ashby merge: our link names the merged-away id, Ashby names the survivor: booked', async () => {
    const j = journey(); const { w } = j;
    w.db.tables.ashby_application_links[0]!.external_candidate_id = fixtureId();
    booked(await j.post('/api/r1/book', j.bookBody()));
  });

  it('(8) a linked application whose mapping was archived, the job re-added and enabled: booked (the link is not re-pointed)', async () => {
    const j = journey(); const { w } = j;
    const old = fixtureId();
    w.db.tables.ashby_job_mappings.push({ id: old, provider: 'ashby', external_job_id: 'world-job', status: 'paused', archived_at: '2029-08-01T00:00:00.000Z' });
    w.db.tables.ashby_application_links[0]!.job_mapping_id = old;
    booked(await j.post('/api/r1/book', j.bookBody()));
    expect(w.db.tables.ashby_application_links[0]!.job_mapping_id).toBe(old);
  });

  it('(9) an email unknown everywhere + a phone naming exactly one person: booked; naming two people: 404', async () => {
    const j = journey(); const { w } = j;
    onDashboardByPhone(w);
    const unknown = 'nobody-knows-me@example.invalid';
    booked(await j.post('/api/r1/book', j.bookBody({ email: unknown })));
    const k = journey();
    onDashboardByPhone(k.w);
    const c = fixtureId();
    k.w.db.seedCandidate({ id: c, name: 'Sibling', email: 'sibling@example.invalid', phone_e164: k.w.typed.phone, decision_use_blocked_at: null });
    Object.assign(k.w.db.linkApplication(fixtureId(), c), { id: fixtureId(), external_candidate_id: fixtureId(), job_mapping_id: k.w.mappingId });
    const answer = await k.post('/api/r1/book', k.bookBody({ email: unknown }));
    expect(answer.status, answer.text).toBe(404);
    expect(k.refusals()).toEqual(['phone_several_people']);
  });

  it('(0152) a job open only for AI interviews (an r1_interview mapping, no role or stages): imported, booked, and nothing of the screening flow is queued', async () => {
    const j = journey(); const { w } = j;
    w.db.tables.ashby_application_links.length = 0;
    w.db.tables.candidates.length = 0;
    Object.assign(w.db.tables.ashby_job_mappings[0]!, { mapping_kind: 'r1_interview', role_id: null, ai_screening_stage_id: null, ta_screening_stage_id: null });
    booked(await j.post('/api/r1/book', j.bookBody()));
    expect(w.db.tables.ashby_application_links[0]).toMatchObject({ job_mapping_id: w.mappingId, intake_type: 'r1_public_booking' });
    expect(w.db.tables.job_queue.every((x) => x.name === 'r1-meet')).toBe(true);
    for (const name of new Set(j.ops.map((o) => o.name))) expect(name, name).not.toMatch(/phone_engagement|resume|ingestion|ashby_operation|profile/);
    expect(j.alerts()).toEqual([]);
  });

  it.each(['AI Interview', 'AI Screening'] as const)('(0152) one person, an application on a screening job and one on an AI-Interview-only job: the choice offers both, picking the %s one books, nothing of the screening flow is queued', async (pick) => {
    const j = journey(); const { w } = j;
    w.db.tables.ashby_application_links.length = 0;
    w.db.tables.candidates.length = 0;
    // The world job is the screening one; a second job is live for AI interviews only.
    const interviewMapping = fixtureId();
    w.db.tables.ashby_job_mappings.push({ id: interviewMapping, provider: 'ashby', external_job_id: 'interview-job', status: 'enabled',
      archived_at: null, mapping_kind: 'r1_interview', role_id: null, ai_screening_stage_id: null, ta_screening_stage_id: null });
    (w.applications.get(w.applicationId) as Record<string, unknown>).job = { id: 'world-job', title: 'Sales Associate (screening)' };
    const second = newApplication(j, 'interview-job', 'Inside Sales (AI interview)');
    const choose = await j.post('/api/r1/book', j.bookBody());
    expect(choose.status, choose.text).toBe(409);
    const options = (choose.body as { options: { option: string; title: string }[] }).options;
    expect(options.map((o) => o.title).sort()).toEqual(['Inside Sales (AI interview)', 'Sales Associate (screening)']);
    const title = pick === 'AI Interview' ? 'Inside Sales (AI interview)' : 'Sales Associate (screening)';
    booked(await j.post('/api/r1/book', j.bookBody({ option: options.find((o) => o.title === title)!.option })));
    const chosen = pick === 'AI Interview' ? second : w.applicationId;
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(w.db.tables.r1_meet_bookings[0]).toMatchObject({ ashby_application_id: chosen });
    expect(w.db.tables.ashby_application_links).toHaveLength(1);
    expect(w.db.tables.ashby_application_links[0]).toMatchObject({ external_application_id: chosen, intake_type: 'r1_public_booking',
      job_mapping_id: pick === 'AI Interview' ? interviewMapping : w.mappingId });
    expect(w.db.tables.job_queue.every((x) => x.name === 'r1-meet')).toBe(true);
    for (const name of new Set(j.ops.map((o) => o.name))) expect(name, name).not.toMatch(/phone_engagement|resume|ingestion|ashby_operation|profile/);
    expect(j.alerts()).toEqual([]);
  });

  /** `count` - 1 more Ashby records of the typed email, each with an Archived application on the job. */
  const duplicates = (w: R1MeetPublicBookingWorld, count: number) => {
    for (let i = 1; i < count; i++) {
      const id = fixtureId(), app = fixtureId();
      w.applications.set(app, { id: app, status: 'Archived', candidate: { id }, job: { id: 'world-job' } });
      w.people.set(id, { id, name: `Dup ${i}`, primaryEmailAddress: { value: w.typed.email }, emailAddresses: [{ value: w.typed.email }],
        applicationIds: [app], doNotContact: false, fraudStatus: null });
    }
  };
  it('(11) 60 Ashby records of one email (production 2026-12-02 answered 503 past 20): booked, one pool count line', async () => {
    const j = journey(); const { w } = j; duplicates(w, 60);
    const answer = await j.post('/api/r1/book', j.bookBody());
    expect(answer.status, answer.text).toBe(201);
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(j.alerts()).toEqual([]);
    expect(j.metas.filter((m) => m.error_category === 'r1_meet_public_pool').map((m) => m.error_type)).toEqual(['records_60_applications_60']);
    expect(w.ashbyCalls.find((c) => c.operation === 'candidate.search')?.body).toEqual({ email: w.typed.email, limit: 100 });
  });
  /** Another local candidate of the SAME Ashby person, on another application of the job. */
  const otherCandidate = (w: R1MeetPublicBookingWorld) => {
    const other = fixtureId(), otherApp = fixtureId();
    w.db.seedCandidate({ id: other, email: 'other-row@example.invalid', phone_e164: null, decision_use_blocked_at: null });
    Object.assign(w.db.linkApplication(otherApp, other), { id: fixtureId(), external_candidate_id: w.personId, job_mapping_id: w.mappingId });
    return other;
  };
  it('(12) the owner\'s case (2026-12-02): a done R1 on another candidate of the person and two eligible roles: 404 at once, no choice offered (0154)', async () => {
    const j = journey(); const { w } = j;
    const second = fixtureId();
    (w.people.get(w.personId) as Record<string, any>).applicationIds.push(second);
    w.applications.set(second, { id: second, status: 'Active', candidate: { id: w.personId }, job: { id: 'world-job', title: 'Inside Sales' } });
    const other = otherCandidate(w);
    w.db.tables.interview_rounds.push({ id: fixtureId(), candidate_id: other, kind: 'sales_r1', status: 'completed', attempts_counted: 2,
      channel: 'browser', expires_at: '2026-10-31T00:00:00.000Z' });
    const answer = await j.post('/api/r1/book', j.bookBody());
    expect(answer.status, answer.text).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: 'not_found' });
    expect(j.refusals()).toEqual(['person_r1_completed']);
    expect(j.metas.some((m) => m.error_category === 'r1_meet_public_choice_offered')).toBe(false);
    expect(w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
    expect(w.db.tables.r1_meet_bookings).toEqual([]);
  });
  it('(12b) a live R1 round on another candidate of the person: 409 already_booked from the gate, before any role is offered (0154)', async () => {
    const j = journey(); const { w } = j;
    const other = otherCandidate(w);
    // A live browser round (HR sent the R1 link), not one the create could re-link.
    w.db.tables.interview_rounds.push({ id: fixtureId(), candidate_id: other, kind: 'sales_r1', status: 'invited', channel: 'browser',
      attempts_counted: 0, attempts_allowed: 2, starts_used: 0, expires_at: new Date(w.now() + 3 * 86400000).toISOString() });
    const answer = await j.post('/api/r1/book', j.bookBody());
    expect(answer.status, answer.text).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: 'already_booked' });
    expect(j.refusals()).toEqual(['person_already_booked']);
    expect(w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
  });
  it('(11b) a full Ashby page of 100 records with more behind it: 503 with the limit alert, nothing booked', async () => {
    const j = journey(); const { w } = j; duplicates(w, 100); w.setSearchMoreData(true);
    const answer = await j.post('/api/r1/book', j.bookBody());
    expect(answer.status, answer.text).toBe(503);
    expect(j.alerts()).toContain('r1_meet_public_match_limit');
    expect(j.metas).toContainEqual(expect.objectContaining({ error_category: 'r1_meet_public_match_limit', error_type: 'search_limit' }));
    expect(w.db.tables.r1_meet_bookings).toEqual([]);
  });
});

// ── 3. Refusals are indistinguishable ──────────────────────────────────────

describe('3. refusals are indistinguishable', () => {
  const person = (w: R1MeetPublicBookingWorld) => w.people.get(w.personId) as Record<string, unknown>;
  const CAUSES: Array<[string, (j: Journey) => void]> = [
    ['not in Ashby', (j) => {
      j.w.db.tables.ashby_application_links.length = 0; j.w.db.tables.candidates.length = 0; j.w.scriptAshby('candidate.search', []);
    }],
    ['the application is not Active', (j) => { (j.w.applications.get(j.w.applicationId) as Record<string, unknown>).status = 'Archived'; }],
    ['a completed browser R1', (j) => { j.w.db.addRound({ candidate_id: j.w.candidateId, channel: 'browser', status: 'completed' }); }],
    ['a completed Meet R1', (j) => { j.w.db.addRound({ candidate_id: j.w.candidateId, channel: 'meet', status: 'completed' }); }],
    ['a counted R1 attempt', (j) => { j.w.db.addRound({ candidate_id: j.w.candidateId, channel: 'browser', status: 'cancelled', attempts_counted: 1 }); }],
    ['a completed R1 on another dashboard row of the same Ashby person', (j) => {
      const other = fixtureId(), app = fixtureId();
      j.w.db.seedCandidate({ id: other, name: 'Same Person Other Row', email: 'same-person-other@example.invalid', decision_use_blocked_at: null });
      Object.assign(j.w.db.linkApplication(app, other, 'archived'), { id: fixtureId(), external_candidate_id: j.w.personId, job_mapping_id: j.w.mappingId });
      j.w.db.addRound({ candidate_id: other, channel: 'browser', status: 'completed' });
    }],
    ['a DSAR hold', (j) => {
      j.w.db.tables.data_subject_requests.push({ candidate_id: j.w.candidateId, request_type: 'restrict', request_status: 'pending' });
    }],
    ['Ashby doNotContact', (j) => { person(j.w).doNotContact = true; }],
  ];

  it('every cause answers the same status, body and headers, after the 2000 ms floor, and writes nothing', async () => {
    const seen: Array<{ cause: string; status: number; text: string; headers: Record<string, unknown>; elapsed: number }> = [];
    for (const [cause, prepare] of CAUSES) {
      setRateLimitStore(new MemoryRateLimitStore());
      const j = journey();
      onDashboardByPhone(j.w);
      prepare(j);
      const bookingsBefore = j.w.db.tables.r1_meet_bookings.length;
      const start = j.w.monotonicNow();
      const response = await j.post('/api/r1/book', j.bookBody());
      const { date: _date, ...headers } = response.headers;
      seen.push({ cause, status: response.status, text: response.text, headers, elapsed: j.w.monotonicNow() - start });
      expect(j.w.db.tables.r1_meet_bookings, cause).toHaveLength(bookingsBefore);
      expect(j.jobs(), cause).toEqual([]);
      expect(j.w.googleFake.calls.filter((c) => !c.path.startsWith('/token')), cause).toEqual([]);
    }
    for (const answer of seen) {
      expect(answer.status, answer.cause).toBe(404);
      expect(answer.text, answer.cause).toBe(NOT_FOUND);
      expect(answer.headers, answer.cause).toEqual(seen[0]!.headers);
      expect(answer.elapsed, answer.cause).toBeGreaterThanOrEqual(2000);
    }
    expect(seen[0]!.headers['cache-control']).toBe('no-store');
    expect(seen[0]!.headers['retry-after']).toBeUndefined();
  });

  it('a resubmit while booked (new request id): 409 already_booked with NO time, after the floor, nothing new', async () => {
    const j = journey();
    onDashboardByPhone(j.w);
    await bookAndInvite(j);
    const before = { bookings: j.w.db.tables.r1_meet_bookings.length, jobs: j.jobs().length, google: j.w.googleFake.calls.length, tags: j.tagWrites().length };
    const start = j.w.monotonicNow();
    const again = await j.post('/api/r1/book', j.bookBody({ slot_start: MOVE_SLOTS[0] }));
    expect(again.status).toBe(409);
    expect(again.text).toBe('{"error":"already_booked"}');
    expect(again.text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(again.headers['retry-after']).toBeUndefined();
    expect(j.w.monotonicNow() - start).toBeGreaterThanOrEqual(2000);
    expect(await j.runJobs()).toEqual([]);
    expect({ bookings: j.w.db.tables.r1_meet_bookings.length, jobs: j.jobs().length, google: j.w.googleFake.calls.length, tags: j.tagWrites().length }).toEqual(before);
  });
});

// ── 4. Slot rules ──────────────────────────────────────────────────────────

describe('4. slot rules', () => {
  const CASES: Array<[string, (j: Journey) => Record<string, unknown>]> = [
    ['before 09:00 IST (08:30)', () => ({ slot_start: '2030-01-02T03:00:00.000Z' })],
    ['after 20:30 IST (21:00)', () => ({ slot_start: '2030-01-01T15:30:00.000Z' })],
    ['off the 30-minute grid (11:45 IST)', () => ({ slot_start: '2030-01-01T06:15:00.000Z' })],
    ['in the past', (j) => { j.w.advance(4 * 60 * MIN); return { slot_start: SLOT, grid_token: j.grid() }; }],
    ['inside the 60-minute notice', (j) => { j.w.advance(2 * 60 * MIN + 31 * MIN); return { slot_start: SLOT, grid_token: j.grid() }; }],
    ['beyond the 7-day horizon', () => ({ slot_start: '2030-01-09T06:00:00.000Z' })],
    ['at capacity (both seats taken)', (j) => { occupySeat(j.w, SLOT); occupySeat(j.w, SLOT); return {}; }],
    ['a grid token older than 30 minutes', (j) => ({ grid_token: j.grid(30 * MIN + 1) })],
  ];

  it.each(CASES)('%s: 409 slot_unavailable before any identity read, nothing written', async (_label, prepare) => {
    const j = journey();
    onDashboardByPhone(j.w);
    const over = prepare(j);
    const bookingsBefore = j.w.db.tables.r1_meet_bookings.length;
    const response = await j.post('/api/r1/book', j.bookBody(over));
    expect(response.status).toBe(409);
    expect(response.text).toBe('{"error":"slot_unavailable"}');
    expect(j.ops.some((o) => o.name === LOCAL_ROWS)).toBe(false);
    expect(j.w.ashbyCalls).toEqual([]);
    expect(j.w.googleFake.calls).toEqual([]);
    expect(j.w.db.tables.r1_meet_bookings).toHaveLength(bookingsBefore);
    expect(j.jobs()).toEqual([]);
  });

  it('the typed email\'s bucket (5 an hour) holds even for refused slots; the 6th lookup is 503 before any read', async () => {
    const j = journey();
    onDashboardByPhone(j.w);
    for (let i = 0; i < 5; i++) {
      // A new phone each time, so only the email bucket fills.
      const answer = await j.post('/api/r1/book', j.bookBody({ slot_start: '2030-01-01T15:30:00.000Z', phone: `+91900000001${i}` }));
      expect(answer.status).toBe(409);
    }
    const sixth = await j.post('/api/r1/book', j.bookBody({ phone: '+919000000019' }));
    expect(sixth.status).toBe(503);
    expect(sixth.body).toEqual({ error: 'temporarily_unavailable' });
    expect(sixth.headers['retry-after']).toBe('60');
    expect(j.ops.some((o) => o.name === LOCAL_ROWS)).toBe(false);
    expect(j.w.db.tables.r1_meet_bookings).toEqual([]);
  });

  it('a slot at capacity reads as unavailable on the grid too', async () => {
    const j = journey();
    occupySeat(j.w, SLOT); occupySeat(j.w, SLOT);
    const slots = await j.send('GET', '/api/r1/book/slots');
    const offered = slots.body.days.flatMap((d: { slots: unknown[] }) => d.slots) as { start_at: string; available: boolean }[];
    expect(offered.find((s) => s.start_at === SLOT)!.available).toBe(false);
    expect(JSON.stringify(slots.body)).not.toMatch(/seat|reason|count/i);
  });

  it('two different candidates racing for the last seat: exactly one 201, the loser 409 and its event removed', async () => {
    const j = journey();
    const { w } = j;
    const second = seedSecondCandidate(j);
    occupySeat(w, SLOT);
    const first = j.bookBody({ email: w.onFile.email, phone: w.onFile.phone });
    const other = j.bookBody({ email: second.email, phone: second.phone, name: 'Second Person Marker' });
    // A real race: neither commit runs until BOTH requests reached the commit RPC, so both passed the
    // slot check (step 7), the precheck and the Google preparation on the same free seat.
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const held = async (_args: Record<string, any>, next: () => Promise<any>) => {
      arrived += 1;
      if (arrived === 2) release();
      await barrier;
      return next();
    };
    w.scriptRpc('r1_meet_create_round_from_public', held, held);
    const [a, b] = await Promise.all([j.post('/api/r1/book', first), j.post('/api/r1/book', other)]);
    expect(arrived).toBe(2);
    expect(w.googleFake.calls.filter((c) => c.method === 'POST' && c.path === EVENTS)).toHaveLength(2);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.text).toBe('{"error":"slot_unavailable"}');
    // The loser's own event is deleted, silently (nothing was ever sent for it).
    const deletes = w.googleFake.calls.filter((c) => c.method === 'DELETE' && c.path.startsWith(`${EVENTS}/`));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.query.sendUpdates).toBe('none');
    const live = w.db.tables.r1_meet_bookings.filter((x) => x.start_at === SLOT && x.status === 'pending');
    expect(live).toHaveLength(2); // the seeded seat and the one winner
    const winners = w.db.tables.r1_meet_bookings.filter((x) => x.public_request_id === first.request_id || x.public_request_id === other.request_id);
    expect(winners).toHaveLength(1);
    // Every Google event that is still on Lexy's calendar belongs to a persisted booking.
    const standing = [...w.googleFake.events.values()].filter((e) => !e.deleted).map((e) => e.id);
    expect(standing).toEqual([winners[0]!.google_calendar_event_id]);
    expect(j.pendingJobs()).toHaveLength(3);
    expect(j.pendingJobs().every((p) => p.booking_id === winners[0]!.id)).toBe(true);
  });
});

// ── 5. Idempotency ─────────────────────────────────────────────────────────

describe('5. idempotency', () => {
  it('the same request id twice: the same 201, one booking, one event, three jobs, one invite', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const body = j.bookBody();
    const first = await j.post('/api/r1/book', body);
    expect(first.status).toBe(201);
    const second = await j.post('/api/r1/book', body);
    expect(second.status).toBe(201);
    expect(second.text).toBe(first.text);
    expect(w.db.tables.r1_meet_bookings).toHaveLength(1);
    expect(w.db.tables.interview_rounds).toHaveLength(1);
    expect(w.db.tables.interview_round_consents).toHaveLength(1);
    expect(w.googleFake.calls.filter((c) => c.method === 'POST' && c.path === EVENTS)).toHaveLength(1);
    expect(w.googleFake.events.size).toBe(1);
    expect(j.jobs()).toHaveLength(3);
    // The replay is answered before any identity read: no second lookup or Ashby read.
    expect(j.ops.filter((o) => o.name === LOCAL_ROWS)).toHaveLength(1);
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);
    // A third copy after the jobs ran still creates and sends nothing.
    const third = await j.post('/api/r1/book', { ...body, grid_token: j.grid() });
    expect(third.status).toBe(201);
    expect(third.text).toBe(first.text);
    expect(await j.runJobs()).toEqual([]);
    expect(j.sends()).toHaveLength(1);
    expect(j.recallCreates()).toHaveLength(1);
    expect(j.tagWrites()).toHaveLength(1);
  });
});

// ── 6. Manage ──────────────────────────────────────────────────────────────

describe('6. manage: the token from the invite', () => {
  it('read, move with a held bot (same Meet, new link, old token dead), the move limit, then cancel through every lane', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const { row, token } = await bookAndInvite(j);
    const meetUrl = row.meet_url;
    const eventId = row.google_calendar_event_id;
    const firstBot = w.db.booking(row.id)!.recall_bot_id;

    const read = await j.post('/api/r1/book/manage', { token });
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ state: 'booked', start_at: SLOT, end_at: SLOT_END, can_move: true, can_cancel: true, moves_left: 3, consent_current: true });

    // MOVE 1: Recall's held bot is released (GET, DELETE), replaced, then the booking moves.
    const googleBefore = w.googleFake.calls.length;
    const moved = await j.post('/api/r1/book/manage/move', { token, slot_start: MOVE_SLOTS[0], grid_token: j.grid() });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({ status: 'moved', start_at: MOVE_SLOTS[0], end_at: plus45(MOVE_SLOTS[0]!) });
    expect(w.googleFake.calls.length).toBe(googleBefore); // no synchronous Calendar work
    expect(w.recallFake.calls.filter((c) => c.method === 'DELETE' && c.path.includes(firstBot))).toHaveLength(1);
    expect(w.db.booking(row.id)).toMatchObject({ status: 'pending', recall_bot_id: null, meet_url: meetUrl, start_at: MOVE_SLOTS[0], move_count: 1 });
    expect(j.pendingJobs()).toEqual([
      { kind: 'ensure_bot', booking_id: row.id },
      { kind: 'calendar_sync', op: 'move', booking_id: row.id },
    ]);
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:move=done']);
    // A new bot for the same Meet under the next generation's key.
    const booking = w.db.booking(row.id)!;
    expect(booking.status).toBe('bot_scheduled');
    expect(j.recallCreates()).toHaveLength(2);
    expect(j.recallCreates()[1]!.headers['idempotency-key']).toBe(r1MeetPublicCreateBotIdempotencyKey(row.id, booking.version, 0));
    expect((j.recallCreates()[1]!.body as { meeting_url: string }).meeting_url).toBe(meetUrl);
    // The new bot joins for the NEW slot, and the round now outlives the new slot.
    const joinAt = Date.parse((j.recallCreates()[1]!.body as { join_at: string }).join_at);
    expect(joinAt).toBeLessThan(Date.parse(MOVE_SLOTS[0]!));
    expect(joinAt).toBeGreaterThan(Date.parse(SLOT));
    expect(Date.parse(w.db.tables.interview_rounds.find((r) => r.id === row.round_id)!.expires_at)).toBeGreaterThan(Date.parse(plus45(MOVE_SLOTS[0]!)));
    // Google: the same event updated with the new time and a NEW manage link; no attendee rewrite.
    expect(j.sends()).toHaveLength(2);
    const update = j.sends()[1]!;
    expect(update.path).toBe(`${EVENTS}/${eventId}`);
    expect(update.body).not.toHaveProperty('attendees');
    expect(update.body).not.toHaveProperty('conferenceData');
    expect(JSON.stringify(update.body)).toContain(MOVE_SLOTS[0]);
    const token2 = j.tokenOf(update);
    expect(token2).not.toBe(token);
    expect(w.googleFake.events.size).toBe(1);
    expect(w.db.booking(row.id)!.meet_url).toBe(meetUrl);

    // The old token is dead, the new one works.
    expect((await j.post('/api/r1/book/manage', { token })).text).toBe(NOT_FOUND);
    const read2 = await j.post('/api/r1/book/manage', { token: token2 });
    expect(read2.body).toMatchObject({ state: 'booked', start_at: MOVE_SLOTS[0], moves_left: 2, can_move: true });
    // A move keeps the booking live: the Ashby tag is neither removed nor added again.
    expect(j.tagWrites()).toHaveLength(1);

    // Moves 2 and 3, each followed by its S05 send; then the limit.
    let current = token2;
    for (const slot of MOVE_SLOTS.slice(1, 3)) {
      const next = await j.post('/api/r1/book/manage/move', { token: current, slot_start: slot, grid_token: j.grid() });
      expect(next.status, next.text).toBe(200);
      expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:move=done']);
      current = j.tokenOf(j.sends().at(-1)!);
    }
    const last = await j.post('/api/r1/book/manage', { token: current });
    expect(last.body).toMatchObject({ start_at: MOVE_SLOTS[2], moves_left: 0, can_move: false, can_cancel: true });
    const refused = await j.post('/api/r1/book/manage/move', { token: current, slot_start: MOVE_SLOTS[3], grid_token: j.grid() });
    expect(refused.status).toBe(409);
    expect(refused.text).toBe('{"error":"move_not_allowed"}');
    expect(w.db.booking(row.id)).toMatchObject({ start_at: MOVE_SLOTS[2], move_count: 3, status: 'bot_scheduled' });
    expect(await j.runJobs()).toEqual([]);
    const lastBot = w.db.booking(row.id)!.recall_bot_id;

    // CANCEL: the booking ends, then the calendar, the tag and the bot follow through their jobs.
    const cancelled = await j.post('/api/r1/book/manage/cancel', { token: current, withdraw_consent: false });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ status: 'cancelled' });
    expect(w.db.booking(row.id)).toMatchObject({ status: 'cancelled', reason: 'candidate_cancelled' });
    expect(w.db.tables.interview_rounds.find((r) => r.id === row.round_id)!.status).toBe('cancelled');
    expect(j.pendingJobs()).toEqual(expect.arrayContaining([
      { kind: 'bot_release', recall_bot_id: lastBot, booking_id: row.id },
      { kind: 'calendar_sync', op: 'cancel', booking_id: row.id },
      { kind: 'ashby_booked_tag', op: 'remove', booking_id: row.id },
    ]));
    expect(j.pendingJobs()).toHaveLength(3);
    const ran = await j.runJobs();
    expect(ran.sort()).toEqual(['ashby_booked_tag:remove=done', 'bot_release=done', 'calendar_sync:cancel=done']);
    const deletes = w.googleFake.calls.filter((c) => c.method === 'DELETE' && c.path === `${EVENTS}/${eventId}`);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.query.sendUpdates).toBe('all'); // the candidate is told
    expect(w.googleFake.events.get(eventId)!.deleted).toBe(true);
    expect(w.db.booking(row.id)!.calendar_state).toBe('cancelled');
    expect(j.tagWrites().map((r) => r.path)).toEqual(['/candidate.addTag', '/candidate.removeTag']);
    expect(j.tags.candidates.get(w.personId)).toEqual([]);
    expect(w.recallFake.calls.filter((c) => c.method === 'DELETE' && c.path.includes(lastBot))).toHaveLength(1);
    // A replay of the cancel answers the same 200; the token is otherwise dead.
    expect((await j.post('/api/r1/book/manage/cancel', { token: current, withdraw_consent: false })).body).toEqual({ status: 'cancelled' });
    expect((await j.post('/api/r1/book/manage', { token: current })).text).toBe(NOT_FOUND);
    expect(await j.runJobs()).toEqual([]);
    expect(j.alerts()).toEqual([]);
  });

  it('cancel with consent withdrawal: consent withdrawn and the recording erasure queued', async () => {
    const j = journey();
    onDashboardByPhone(j.w);
    const { row, token } = await bookAndInvite(j);
    const cancelled = await j.post('/api/r1/book/manage/cancel', { token, withdraw_consent: true });
    expect(cancelled.body).toEqual({ status: 'cancelled' });
    const consentRow = j.w.db.tables.interview_round_consents.find((c) => c.round_id === row.round_id)!;
    expect(consentRow.withdrawn_at).not.toBeNull();
    expect(consentRow.proof).toMatchObject({ decision: 'withdrawn', source: 'r1_public_booking' });
    expect(j.w.db.tables.job_queue.filter((x) => x.name === 'r1.recording.erase')).toHaveLength(1);
    expect((await j.runJobs()).sort()).toEqual(['ashby_booked_tag:remove=done', 'bot_release=done', 'calendar_sync:cancel=done']);
  });

  it('a move into an overlapping slot that only the candidate\'s own seat fills: own seat discounted once, move succeeds', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const { row, token } = await bookAndInvite(j);
    // Somebody else holds the other seat of the SAME interval: 06:00-06:45 is full (2 of 2).
    occupySeat(w, SLOT);
    // 06:30-07:15 overlaps both 06:00-06:45 bookings: only discounting the own one leaves a seat.
    const slots = await j.send('GET', '/api/r1/book/slots');
    const offered = slots.body.days.flatMap((d: { slots: unknown[] }) => d.slots) as { start_at: string; available: boolean }[];
    expect(offered.find((s) => s.start_at === MOVE_SLOTS[0])!.available).toBe(false);
    const moved = await j.post('/api/r1/book/manage/move', { token, slot_start: MOVE_SLOTS[0], grid_token: j.grid() });
    expect(moved.status, moved.text).toBe(200);
    expect(w.db.booking(row.id)).toMatchObject({ start_at: MOVE_SLOTS[0], move_count: 1 });
    // A move into a slot that stays full even without the own seat is refused before Recall.
    occupySeat(w, MOVE_SLOTS[1]!); occupySeat(w, MOVE_SLOTS[1]!);
    const recallBefore = w.recallFake.calls.length;
    const full = await j.post('/api/r1/book/manage/move', { token, slot_start: MOVE_SLOTS[1], grid_token: j.grid() });
    expect(full.status).toBe(409);
    expect(full.body).toEqual({ error: 'slot_unavailable' });
    expect(w.recallFake.calls.length).toBe(recallBefore);
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:move=done']);
  });

  it('a move and then a cancel before any job ran: the jobs converge on the cancellation (no move send, one silent-or-notified delete)', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const { row, token } = await bookAndInvite(j);
    const sendsBefore = j.sends().length;
    expect((await j.post('/api/r1/book/manage/move', { token, slot_start: MOVE_SLOTS[0], grid_token: j.grid() })).status).toBe(200);
    // The move send has not happened yet, so the invite's token is still the live one.
    expect((await j.post('/api/r1/book/manage/cancel', { token, withdraw_consent: false })).body).toEqual({ status: 'cancelled' });
    const ran = await j.runJobs();
    expect(ran.every((r) => r.endsWith('=done'))).toBe(true);
    expect(w.db.booking(row.id)).toMatchObject({ status: 'cancelled', reason: 'candidate_cancelled', recall_bot_id: null, calendar_state: 'cancelled' });
    // No bot for a cancelled booking survives, no moved time is ever sent, and the event is gone.
    const bots = j.recallCreates().length;
    expect(bots).toBe(1);
    const moveSends = j.sends().slice(sendsBefore).filter((c) => c.method !== 'DELETE');
    expect(moveSends).toEqual([]);
    expect(w.googleFake.events.get(row.google_calendar_event_id)!.deleted).toBe(true);
    expect(j.tags.candidates.get(w.personId)).toEqual([]);
    expect(await j.runJobs()).toEqual([]);
  });

  it('cancel, then book again with a new request id: a new event, a new invite and token, the tag back on', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const first = await bookAndInvite(j);
    expect((await j.post('/api/r1/book/manage/cancel', { token: first.token, withdraw_consent: false })).status).toBe(200);
    expect((await j.runJobs()).sort()).toEqual(['ashby_booked_tag:remove=done', 'bot_release=done', 'calendar_sync:cancel=done']);
    expect(j.tags.candidates.get(w.personId)).toEqual([]);

    const again = await j.post('/api/r1/book', j.bookBody({ slot_start: MOVE_SLOTS[1] }));
    expect(again.status, again.text).toBe(201);
    expect(again.body).toEqual({ status: 'booked', start_at: MOVE_SLOTS[1], end_at: plus45(MOVE_SLOTS[1]!) });
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);
    const rebooked = w.db.tables.r1_meet_bookings.find((b) => b.id === j.bookingIds.at(-1))!;
    expect(rebooked.id).not.toBe(first.row.id);
    expect(rebooked).toMatchObject({ status: 'bot_scheduled', calendar_state: 'invited', start_at: MOVE_SLOTS[1] });
    expect(w.googleFake.events.get(rebooked.google_calendar_event_id)!.deleted).toBe(false);
    expect(w.googleFake.events.get(first.row.google_calendar_event_id)!.deleted).toBe(true);
    const token2 = j.tokenOf(j.sends().at(-1)!);
    expect(token2).not.toBe(first.token);
    expect((await j.post('/api/r1/book/manage', { token: first.token })).text).toBe(NOT_FOUND);
    expect((await j.post('/api/r1/book/manage', { token: token2 })).body).toMatchObject({ state: 'booked', start_at: MOVE_SLOTS[1] });
    expect(j.tags.candidates.get(w.personId)!.map((t) => t.title)).toEqual([R1_MEET_BOOKED_TAG_TITLE]);
    expect(j.tagWrites().map((r) => r.path)).toEqual(['/candidate.addTag', '/candidate.removeTag', '/candidate.addTag']);
  });

  it('the manage link shares one bucket of 10 an hour across read, move, cancel and consent; the 11th is 503 Retry-After 60', async () => {
    const j = journey();
    onDashboardByPhone(j.w);
    const { row, token } = await bookAndInvite(j);
    for (let i = 0; i < 7; i++) expect((await j.post('/api/r1/book/manage', { token })).status).toBe(200);
    expect((await j.post('/api/r1/book/manage/consent', { token, consent: j.consent() })).status).toBe(200);
    expect((await j.post('/api/r1/book/manage/move', { token, slot_start: SLOT, grid_token: j.grid() })).status).toBe(200); // the slot already held answers 200 moved (S06 fix round, S06-WEB-2); it still spends the bucket
    expect((await j.post('/api/r1/book/manage', { token })).status).toBe(200); // the 10th
    const over = await j.post('/api/r1/book/manage/cancel', { token, withdraw_consent: false });
    expect(over.status).toBe(503);
    expect(over.body).toEqual({ error: 'temporarily_unavailable' });
    expect(over.headers['retry-after']).toBe('60');
    expect(j.w.db.booking(row.id)!.status).toBe('bot_scheduled');
    // The next hour's bucket admits it again.
    j.w.advance(60 * MIN);
    expect((await j.post('/api/r1/book/manage', { token })).status).toBe(200);
  });

  it('a wrong token, a token after the slot ended, and manage after the slot start are refused as contracted', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const { row, token } = await bookAndInvite(j);
    const wrong = Buffer.alloc(32, 9).toString('base64url');
    for (const path of ['/api/r1/book/manage', '/api/r1/book/manage/cancel']) {
      const body = path.endsWith('cancel') ? { token: wrong, withdraw_consent: false } : { token: wrong };
      const answer = await j.post(path, body);
      expect(answer.status, path).toBe(404); expect(answer.text).toBe(NOT_FOUND);
    }
    expect((await j.post('/api/r1/book/manage/move', { token: wrong, slot_start: MOVE_SLOTS[0], grid_token: j.grid() })).text).toBe(NOT_FOUND);
    expect((await j.post('/api/r1/book/manage/consent', { token: wrong, consent: j.consent() })).text).toBe(NOT_FOUND);
    // A malformed token is a body error, not a lookup.
    expect((await j.post('/api/r1/book/manage', { token: 'short' })).body).toEqual({ error: 'invalid_request' });

    // After the slot start (and inside the 30-minute cutoff) nothing can change any more.
    w.advance(Date.parse(row.start_at) - w.now() + MIN);
    const inSlot = await j.post('/api/r1/book/manage', { token });
    expect(inSlot.status).toBe(200);
    expect(inSlot.body).toMatchObject({ can_move: false, can_cancel: false });
    const move = await j.post('/api/r1/book/manage/move', { token, slot_start: '2030-01-01T09:00:00.000Z', grid_token: j.grid() });
    expect(move.status).toBe(409); expect(move.body).toEqual({ error: 'move_not_allowed' });
    const cancel = await j.post('/api/r1/book/manage/cancel', { token, withdraw_consent: false });
    expect(cancel.status).toBe(409); expect(cancel.body).toEqual({ error: 'cancel_not_allowed' });
    expect(w.db.booking(row.id)!.status).toBe('bot_scheduled');

    // After the slot end the token is expired: the uniform not_found.
    w.advance(Date.parse(row.end_at) - w.now());
    expect((await j.post('/api/r1/book/manage', { token })).text).toBe(NOT_FOUND);
    expect((await j.post('/api/r1/book/manage/cancel', { token, withdraw_consent: false })).text).toBe(NOT_FOUND);
    expect(j.pendingJobs()).toEqual([]);
  });
});

// ── 7. Consent ─────────────────────────────────────────────────────────────

describe('7. consent', () => {
  const newerTemplate = (w: R1MeetPublicBookingWorld) => {
    const next = { id: fixtureId(), version: '2030-02', locale: 'en-IN', title: 'R1 consent notice', body_md: 'Newer world notice copy.',
      required_consents: [...FOUR_KEYS], is_active: true };
    w.db.tables.interview_round_consent_templates.push(next);
    return next;
  };

  const REFUSED: Array<[string, (j: Journey) => Record<string, unknown>, number, unknown]> = [
    ...FOUR_KEYS.map((key): [string, (j: Journey) => Record<string, unknown>, number, unknown] => [
      `without the "${key}" key`, (j) => ({ consent: j.consent({ consents: FOUR_KEYS.filter((k) => k !== key) }) }), 400, { error: 'invalid_request' }]),
    ['without the India tick', (j) => ({ consent: j.consent({ in_india: false }) }), 400, { error: 'invalid_request' }],
    ['against an old template version', (j) => { newerTemplate(j.w); return { consent: j.consent({ template_version: '2030-01' }) }; },
      409, { error: 'consent_stale', template_version: '2030-02' }],
    ['with an unknown consent key', (j) => ({ consent: j.consent({ consents: [...FOUR_KEYS, 'marketing'] }) }), 201, null],
  ];

  it.each(REFUSED)('book %s', async (_label, prepare, status, body) => {
    const j = journey();
    onDashboardByPhone(j.w);
    const response = await j.post('/api/r1/book', j.bookBody(prepare(j)));
    expect(response.status).toBe(status);
    if (status === 201) return; // extra granted keys are allowed: the row records the template's own keys
    expect(response.body).toEqual(body);
    expect(j.ops.some((o) => o.name === LOCAL_ROWS)).toBe(false);
    expect(j.w.ashbyCalls).toEqual([]);
    expect(j.w.googleFake.calls).toEqual([]);
    expect(j.w.db.tables.r1_meet_bookings).toEqual([]);
    expect(j.w.db.tables.interview_round_consents).toEqual([]);
  });

  it('re-consent on the manage page after a newer notice (contracts 4.1 item 8)', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    const { row, token } = await bookAndInvite(j);
    const next = newerTemplate(w);
    expect((await j.send('GET', '/api/r1/book/consent-template')).body.version).toBe('2030-02');
    expect((await j.post('/api/r1/book/manage', { token })).body).toMatchObject({ consent_current: false });

    const stale = await j.post('/api/r1/book/manage/consent', { token, consent: j.consent({ template_version: '2030-01' }) });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'consent_stale', template_version: '2030-02' });
    const incomplete = await j.post('/api/r1/book/manage/consent', { token, consent: j.consent({ template_version: '2030-02', consents: FOUR_KEYS.slice(1) }) });
    expect(incomplete.status).toBe(400);
    const noIndia = await j.post('/api/r1/book/manage/consent', { token, consent: j.consent({ template_version: '2030-02', in_india: false }) });
    expect(noIndia.status).toBe(400);
    expect(w.db.tables.interview_round_consents).toHaveLength(1);

    const googleBefore = w.googleFake.calls.length;
    const ok = await j.post('/api/r1/book/manage/consent', { token, consent: j.consent({ template_version: '2030-02' }) });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ status: 'consented' });
    const consents = w.db.tables.interview_round_consents.filter((c) => c.round_id === row.round_id);
    expect(consents).toHaveLength(2);
    expect(consents[0]).toMatchObject({ template_id: w.template.id, proof: { decision: 'superseded' } });
    expect(consents[0]!.withdrawn_at).not.toBeNull();
    expect(consents[1]).toMatchObject({ template_id: next.id, method: 'candidate_web', withdrawn_at: null, consents: [...FOUR_KEYS],
      proof: { decision: 'granted', template_version: '2030-02', source: 'r1_public_booking', india_location_confirmed: true, user_agent: AGENT } });
    expect((await j.post('/api/r1/book/manage', { token })).body).toMatchObject({ consent_current: true, state: 'booked' });
    // Re-consent changes no booking, sends nothing and rotates no token.
    expect(w.googleFake.calls.length).toBe(googleBefore);
    expect(j.pendingJobs()).toEqual([]);
    expect(w.db.booking(row.id)).toMatchObject({ status: 'bot_scheduled', start_at: SLOT });
  });

  it('the one checkbox (0163): the notice offers the agreement, the booking records it, a five-box booking stays current', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    // A five-box booking first (an old page): no agreement in its proof, and it stays current.
    const five = await bookAndInvite(j);
    const fiveRow = w.db.tables.interview_round_consents.find((c) => c.round_id === five.row.round_id)!;
    const fiveBefore = structuredClone(fiveRow);
    expect(fiveRow.proof).not.toHaveProperty('agreement');

    const notice = await j.send('GET', '/api/r1/book/consent-template');
    expect(notice.body.agreement).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), version: '2026-12-07.1',
      text: 'I have read and understood the notice above, I agree to each of the points listed, and I confirm I am located in India.' });
    expect((await j.post('/api/r1/book/manage', { token: five.token })).body).toMatchObject({ consent_current: true });

    // The same notice through the manage page with the one checkbox: the live row is superseded.
    const agreed = await j.post('/api/r1/book/manage/consent', { token: five.token, consent: j.consent({ agreement_id: notice.body.agreement.id }) });
    expect(agreed.status).toBe(200);
    const rows = w.db.tables.interview_round_consents.filter((c) => c.round_id === five.row.round_id);
    expect(rows).toHaveLength(2);
    const { withdrawn_at: _a, proof: oldProof, ...oldRest } = rows[0]!;
    const { withdrawn_at: _b, proof: beforeProof, ...beforeRest } = fiveBefore;
    expect(oldRest).toEqual(beforeRest);
    expect(oldProof).toEqual({ ...(beforeProof as object), decision: 'superseded', superseded_at: expect.any(String) });
    expect(rows[1]).toMatchObject({ template_id: w.template.id, method: 'candidate_web', consents: [...FOUR_KEYS], withdrawn_at: null,
      proof: { decision: 'granted', india_location_confirmed: true, agreement: { form: 'single_checkbox', id: notice.body.agreement.id,
        text: notice.body.agreement.text } } });
    expect((rows[1]!.proof as { agreement: { items: { type: string; label: string }[] } }).agreement.items.map((i) => i.type))
      .toEqual(notice.body.consent_items.map((i: { type: string }) => i.type));
    expect((rows[1]!.proof as { agreement: { items: { type: string; label: string }[] } }).agreement.items.map((i) => i.label))
      .toEqual(notice.body.consent_items.map((i: { label: string }) => i.label));
    expect((await j.post('/api/r1/book/manage', { token: five.token })).body).toMatchObject({ consent_current: true });

    // A newer notice: the old agreement id is stale wording, the new one is accepted.
    newerTemplate(w);
    const old = await j.post('/api/r1/book/manage/consent', { token: five.token,
      consent: j.consent({ template_version: '2030-02', agreement_id: notice.body.agreement.id }) });
    expect(old.status).toBe(409);
    expect(old.body).toEqual({ error: 'consent_stale', template_version: '2030-02' });
    expect(w.db.tables.interview_round_consents.filter((c) => c.round_id === five.row.round_id)).toHaveLength(2);
  });
});

// ── 8. Dark ────────────────────────────────────────────────────────────────

describe('8. dark: all seven routes answer 503 booking_disabled and touch nothing', () => {
  /** Every Meet and public variable blank, then exactly what a case sets. */
  const stubEnv = (values: Record<string, string>) => {
    for (const name of R1_MEET_ENV_VARIABLES) vi.stubEnv(name, '');
    vi.stubEnv('R1_ENABLED', '');
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  };
  const meetOn = (): Record<string, string> => ({
    R1_ENABLED: 'true', R1_MEET_ENABLED: 'true', RECALL_API_KEY: FAKE_RECALL_API_KEY,
    RECALL_WEBHOOK_SECRET: 'whsec' + '_' + Buffer.alloc(32, 5).toString('base64'),
    R1_MEET_ASHBY_DEX_USER_ID: fixtureId(), R1_MEET_SERVICE_USER_ID: fixtureId(), WEB_ORIGIN: 'https://hello.example.test',
    R1_MEET_GOOGLE_DEX_EMAIL: 'lexy@hello.example.test',
    R1_MEET_GOOGLE_OAUTH_CLIENT_ID: ['hello', 'r1', 'e2e'].join('-') + '.apps.googleusercontent.com',
    R1_MEET_GOOGLE_OAUTH_CLIENT_SECRET: 'e2e-cs-' + 's'.repeat(30),
    R1_MEET_GOOGLE_OAUTH_REFRESH_TOKEN: 'e2e-rt-' + 'r'.repeat(40),
  });
  const OFF: Array<[string, () => Record<string, string>]> = [
    ['R1_MEET_PUBLIC_BOOKING_ENABLED off', () => ({ ...meetOn(), R1_MEET_PUBLIC_BOOKING_ENABLED: 'false' })],
    ['R1_MEET_PUBLIC_BOOKING_ENABLED unset', () => meetOn()],
    ['R1_MEET_ENABLED off (public flag on)', () => ({ ...meetOn(), R1_MEET_ENABLED: 'false', R1_MEET_PUBLIC_BOOKING_ENABLED: 'true' })],
  ];

  it.each(OFF)('%s, through the production flag readers with the world ports injected', async (_label, env) => {
    stubEnv(env());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const j = journey();
    const { w } = j;
    // The production readers decide: no `config` override.
    const { config: _config, ...withoutConfig } = j.deps;
    const app = createApp({ nodeEnv: 'test', webOrigin: ORIGIN,
      authDeps: { getUser: (async () => { throw new Error('e2e: auth reached'); }) as never },
      auditSinkOverride: async () => { throw new Error('e2e: audit reached'); }, r1BookDeps: withoutConfig });
    const token = Buffer.alloc(32, 3).toString('base64url');
    const bodies: Record<string, unknown> = {
      '/api/r1/book': j.bookBody(),
      '/api/r1/book/manage': { token },
      '/api/r1/book/manage/move': { token, slot_start: SLOT, grid_token: j.grid() },
      '/api/r1/book/manage/cancel': { token, withdraw_consent: true },
      '/api/r1/book/manage/consent': { token, consent: j.consent() },
    };
    w.db.calls.length = 0;
    for (const op of R1_BOOK_OPERATIONS) {
      const call = op.method === 'GET' ? request(app).get(op.path) : request(app).post(op.path);
      const response = await call.set('Origin', ORIGIN).send((op.method === 'POST' ? bodies[op.path] : undefined) as object);
      expect(response.status, `${op.method} ${op.path}`).toBe(503);
      expect(response.text).toBe('{"error":"booking_disabled"}');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['retry-after']).toBeUndefined();
    }
    expect(w.db.calls).toEqual([]);
    expect(j.ops).toEqual([]);
    expect(w.ashbyCalls).toEqual([]);
    expect(w.googleFake.calls).toEqual([]);
    expect(w.recallFake.calls).toEqual([]);
    expect(j.tags.requests).toEqual([]);
    expect(j.enqueued).toEqual([]);
    expect(w.sleeps).toEqual([]);
  });

  it('turning the public flag off mid-journey closes all seven, including manage for an existing booking', async () => {
    const j = journey();
    onDashboardByPhone(j.w);
    const { token } = await bookAndInvite(j);
    j.setPublic(false);
    j.ops.length = 0;
    const googleBefore = j.w.googleFake.calls.length;
    for (const op of R1_BOOK_OPERATIONS) {
      const response = await j.send(op.method as 'GET' | 'POST', op.path, op.method === 'POST' ? { token } : undefined);
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'booking_disabled' });
    }
    expect(j.ops).toEqual([]);
    expect(j.w.googleFake.calls.length).toBe(googleBefore);
  });
});

// ── 9. Rollback drain ──────────────────────────────────────────────────────

describe('9. rollback drain: Meet off, the sweep tick', () => {
  it('future public bookings drain, their events are cancelled, and the Meet-off catch-up removes the tag', async () => {
    const j = journey();
    const { w } = j;
    const second = seedSecondCandidate(j);
    const a = await bookAndInvite(j, { email: w.onFile.email, phone: w.onFile.phone });
    const b = await bookAndInvite(j, { email: second.email, phone: second.phone, slot_start: MOVE_SLOTS[1] });
    expect(j.tagWrites().filter((r) => r.path === '/candidate.addTag')).toHaveLength(2);
    const bots = [a.row.id, b.row.id].map((id) => w.db.booking(id)!.recall_bot_id as string);

    // Roll back: Meet (and so the public link) off. No lane; the tick is the drain's door (b).
    j.setMeet(false);
    j.setPublic(false);
    w.advance(6 * MIN); // the backstop takes bookings untouched for 5 minutes
    const tick = createR1MeetSweepTick({
      lane: null, meetConfig: () => ({ enabled: false, status: 'disabled' }),
      drainConfig: () => getR1MeetDrainConfig({ RECALL_API_KEY: FAKE_RECALL_API_KEY }),
      client: j.db, now: w.now, recall: w.recall, log: { info: j.flow.log.info, warn: j.flow.log.warn, error: j.flow.log.error },
      calendar: j.calendar, ashbyTag: j.ashbyTag,
    });
    expect(await tick()).toBe(true);
    for (const id of [a.row.id, b.row.id]) {
      expect(w.db.booking(id)).toMatchObject({ status: 'drained', calendar_state: 'cancelled' });
      expect(w.db.booking(id)!.recall_bot_id).toBeNull();
    }
    for (const bot of bots) expect(w.recallFake.calls.filter((c) => c.method === 'DELETE' && c.path.includes(bot))).toHaveLength(1);
    for (const event of [a.row.google_calendar_event_id, b.row.google_calendar_event_id]) {
      const deletes = w.googleFake.calls.filter((c) => c.method === 'DELETE' && c.path === `${EVENTS}/${event}`);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.query.sendUpdates).toBe('all');
      expect(w.googleFake.events.get(event)!.deleted).toBe(true);
    }
    // S11: the tag is removed from both people by the catch-up (no r1-meet lane while Meet is off).
    expect(j.tagWrites().filter((r) => r.path === '/candidate.removeTag').map((r) => r.body.candidateId).sort())
      .toEqual([w.personId, second.personId].sort());
    expect(j.tags.candidates.get(w.personId)).toEqual([]);
    expect(j.tags.candidates.get(second.personId)).toEqual([]);
    // The trigger jobs wait for the lane; the dispatcher defers them while Meet is off.
    const ran = await j.runJobs();
    expect(ran.length).toBeGreaterThan(0);
    for (const outcome of ran) expect(outcome).toMatch(/=defer:r1_meet_inactive$/);
    // A second tick a bucket later finds nothing more to do.
    w.advance(16 * MIN);
    await tick();
    expect(j.tagWrites()).toHaveLength(4);
    expect(w.googleFake.calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);

    // Meet comes back: the waiting trigger jobs run and change nothing a second time.
    j.setMeet(true);
    w.advance(5 * MIN);
    const after = await j.runJobs();
    expect(after.length).toBeGreaterThan(0);
    for (const outcome of after) expect(outcome).toMatch(/=done$/);
    expect(w.googleFake.calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
    expect(j.tagWrites()).toHaveLength(4);
    expect(j.recallCreates()).toHaveLength(2);
    for (const id of [a.row.id, b.row.id]) expect(w.db.booking(id)!.status).toBe('drained');
  });

  it('a booking drained before its jobs ever ran: when Meet returns, no invite, no bot and no tag reach anyone', async () => {
    const j = journey();
    const { w } = j;
    onDashboardByPhone(w);
    expect((await j.post('/api/r1/book', j.bookBody())).status).toBe(201);
    const row = w.db.tables.r1_meet_bookings[0]!;
    // Meet turns off before the lane claimed any of the three create jobs.
    j.setMeet(false);
    j.setPublic(false);
    w.advance(6 * MIN);
    const tick = createR1MeetSweepTick({
      lane: null, meetConfig: () => ({ enabled: false, status: 'disabled' }),
      drainConfig: () => getR1MeetDrainConfig({ RECALL_API_KEY: FAKE_RECALL_API_KEY }),
      client: j.db, now: w.now, recall: w.recall, log: j.flow.log, calendar: j.calendar, ashbyTag: j.ashbyTag,
    });
    await tick();
    expect(w.db.booking(row.id)).toMatchObject({ status: 'drained', calendar_state: 'cancelled' });
    // The event was never sent to anybody: it had no attendee when it was deleted, so Google mails
    // nobody (S05 deletes with `all` for `created` too, a deviation recorded in contracts section 9).
    const deletes = w.googleFake.calls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(w.googleFake.events.get(row.google_calendar_event_id)!.fields).not.toHaveProperty('attendees');
    expect(w.googleFake.events.get(row.google_calendar_event_id)!.deleted).toBe(true);
    // Meet back on: every queued job (invite, tag add, ensure_bot and the trigger jobs) converges.
    j.setMeet(true);
    const ran = await j.runJobs();
    for (const outcome of ran) expect(outcome).toMatch(/=done$/);
    expect(j.sends().filter((c) => c.method !== 'DELETE')).toEqual([]); // no invite or move send
    expect(j.recallCreates()).toEqual([]);
    expect(j.tags.candidates.get(w.personId)).toEqual([]);
    expect(j.tagWrites().filter((r) => r.path === '/candidate.addTag')).toEqual([]);
    expect(w.db.booking(row.id)!.manage_token_digest).toBeNull();
  });
});

// ── 10. Privacy across the whole journey ───────────────────────────────────

describe('10. privacy across scenarios 1-6 in one journey', () => {
  /** Raw typed values that normalise to the world's typed identity. */
  const RAW = { name: 'Typed Visitor Marker', email: '  Typed-Visitor@EXAMPLE.invalid ', phone: '+91 98765-43210' };

  async function wholeJourney(j: Journey) {
    const typed = (over: Record<string, unknown> = {}) => j.bookBody({ name: RAW.name, email: RAW.email, phone: RAW.phone, ...over });
    const tokens: string[] = [];
    // 1 + 2: on-the-spot import (the typed email is a secondary Ashby address), book, the three jobs.
    const body = typed();
    expect((await j.post('/api/r1/book', body)).status).toBe(201);
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:invite=done', 'ashby_booked_tag:add=done']);
    tokens.push(j.tokenOf(j.sends().at(-1)!));
    // 3: a refusal (honeypot) and a resubmit while booked. 4: a stale grid token.
    expect((await j.post('/api/r1/book', typed({ website: 'filled' }))).status).toBe(404);
    expect((await j.post('/api/r1/book', typed())).status).toBe(409);
    // 5: the replay.
    expect((await j.post('/api/r1/book', { ...body, grid_token: j.grid() })).status).toBe(201);
    // 6: manage, re-consent, move (+ S05 move send), cancel (+ its jobs).
    expect((await j.post('/api/r1/book/manage', { token: tokens[0] })).status).toBe(200);
    expect((await j.post('/api/r1/book/manage/consent', { token: tokens[0], consent: j.consent() })).status).toBe(200);
    expect((await j.post('/api/r1/book/manage/move', { token: tokens[0], slot_start: MOVE_SLOTS[0], grid_token: j.grid() })).status).toBe(200);
    expect(await j.runJobs()).toEqual(['ensure_bot=done', 'calendar_sync:move=done']);
    tokens.push(j.tokenOf(j.sends().at(-1)!));
    expect((await j.post('/api/r1/book/manage', { token: tokens[0] })).status).toBe(404);
    expect((await j.post('/api/r1/book/manage/cancel', { token: tokens[1], withdraw_consent: true })).status).toBe(200);
    expect((await j.runJobs()).sort()).toEqual(['ashby_booked_tag:remove=done', 'bot_release=done', 'calendar_sync:cancel=done']);
    return tokens;
  }

  it('typed name, email and phone and the raw manage tokens appear nowhere but their sanctioned places', async () => {
    const j = journey();
    const { w } = j;
    // An Ashby-only person: the typed values are distinct from every stored value.
    w.db.tables.ashby_application_links.length = 0;
    w.db.tables.candidates.length = 0;
    const tokens = await wholeJourney(j);

    const digests = tokens.map((t) => r1MeetManageTokenDigest(t, w.source)!);
    const typedMarkers = [RAW.name, RAW.email, RAW.email.trim(), RAW.phone, w.typed.name, w.typed.email, w.typed.phone,
      '9876543210', 'Typed-Visitor', 'typed-visitor'];
    const dump = (value: unknown) => inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });

    // Every surface except the two sanctioned lookups (the read-only local lookup RPC body and the
    // candidate.search POST body, both normalised) and except Google (checked separately below).
    const surfaces = dump({
      answers: j.answers, metas: j.metas, lines: j.lines, audits: j.audits, enqueued: j.enqueued,
      tables: w.db.tables, dbOps: j.ops.filter((o) => o.name !== LOCAL_ROWS), worldDbCalls: w.db.calls.filter((c) => c.name !== LOCAL_ROWS),
      ashby: w.ashbyCalls.filter((c) => c.operation !== 'candidate.search'), tagAshby: j.tags.requests, recall: w.recallFake.calls,
      timeline: w.timeline,
    });
    for (const marker of [...typedMarkers, ...tokens]) expect(surfaces, marker).not.toContain(marker);
    // Positive controls: the scan covers the rows, the logs and the job payloads.
    expect(surfaces).toContain(j.bookingIds[0]!);
    expect(surfaces).toContain(digests[1]!);
    expect(j.lines.length).toBe(j.metas.length);
    expect(j.metas.length).toBeGreaterThan(0);

    // The sanctioned lookups: normalised typed values only, and only the expected keys.
    const local = j.ops.filter((o) => o.name === LOCAL_ROWS);
    expect(local.length).toBeGreaterThan(0);
    // The duplicates release: by the typed email only, or by the typed phone only (the fallback).
    for (const call of local) expect([{ p_email: w.typed.email, p_phone: null, p_limit: 101 }, { p_email: null, p_phone: w.typed.phone, p_limit: 101 }])
      .toContainEqual(call.args);
    const searches = w.ashbyCalls.filter((c) => c.operation === 'candidate.search');
    expect(searches.length).toBeGreaterThan(0);
    for (const call of searches) expect(call.body).toEqual({ email: w.typed.email, limit: expect.any(Number) });
    for (const marker of [RAW.name, RAW.email.trim(), RAW.phone, 'Typed-Visitor']) expect(dump([local, searches]), marker).not.toContain(marker);
    for (const row of w.db.tables.r1_meet_public_throttle) expect(row.key_digest).toMatch(/^[a-f0-9]{64}$/);

    // Google: no typed value at all; the on-file email only as the attendee of the one invite write;
    // each raw manage token only inside the description of the one send that carried it.
    const google = w.googleFake.calls;
    for (const marker of typedMarkers) expect(dump(google), marker).not.toContain(marker);
    const withEmail = google.filter((c) => dump(c).includes(w.onFile.email));
    expect(withEmail).toHaveLength(1);
    const invite = withEmail[0]!;
    expect(invite.query.sendUpdates).toBe('all');
    expect((invite.body as { attendees: { email: string }[] }).attendees).toEqual([expect.objectContaining({ email: w.onFile.email })]);
    const { attendees: _attendees, ...inviteRest } = invite.body as Record<string, unknown>;
    expect(dump(inviteRest)).not.toContain(w.onFile.email);
    for (const token of tokens) {
      const carriers = google.filter((c) => dump(c).includes(token));
      expect(carriers, token).toHaveLength(1);
      const { description, ...rest } = carriers[0]!.body as { description: string };
      expect(description.split(token)).toHaveLength(2);
      expect(description).toContain(`/book/manage#m=${token}`);
      expect(dump({ ...carriers[0]!, body: rest })).not.toContain(token);
    }
    // No HTTP answer carries an id, the on-file email, the Meet URL, a token, a digest or a manage link.
    const answered = dump(j.answers);
    const row = w.db.tables.r1_meet_bookings[0]!;
    for (const secret of [row.id, row.round_id, row.candidate_id, w.onFile.email, w.onFile.phone, row.meet_url, ...tokens, ...digests, '#m=']) {
      expect(answered, String(secret)).not.toContain(String(secret));
    }
    // The logs are closed metadata only.
    for (const entry of j.metas) for (const key of Object.keys(entry)) expect(['error_category', 'error_type', 'http_status']).toContain(key);
    // The Recall requests never carry the on-file email either.
    expect(dump(w.recallFake.calls)).not.toContain(w.onFile.email);
  });
});
