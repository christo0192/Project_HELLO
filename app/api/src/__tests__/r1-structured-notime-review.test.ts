/**
 * No time pressure, review follow-up (orchestrator 2026-12-25, after the adversarial review
 * review-api.md): independent tests for the gaps it found. Rulings R2.1, R2.4, R2.5, R2.8.
 *
 *   A. The 90-minute Recall timer (5400 s) only for a booking that will really run structured, the way
 *      `lib/r1/structured/resolve.ts` decides it at admission: pinned (any switch) -> structured;
 *      unpinned and started -> the mock call; tied by any source -> structured (any switch); untied
 *      with a live attachment on the job -> structured only while R1_STRUCTURED_INTERVIEWS is on.
 *      Everything that runs as the mock call sends today's exact body (2700 s).
 *   B. A failing read inside the reader never fails or retries the bot creation: the bot is created
 *      once, with the LONGER timer (5400 s, the safe fallback), and no log line names the candidate.
 *   C. `booked_before_attach` (R2.5) counts only bookings whose Recall bot was created while the job
 *      had no structured bot; an unreadable count still attaches (201) with `booked_before_attach: null`.
 *   D. A save racing the publish-time rewrite of `max_minutes` to 30 ends in 409 `revision_conflict`
 *      for the loser: never a lost save, never a version published with a value other than 30.
 *   E. The paged transcript read: a row served twice (pages overlapping) reaches the scorer once; at
 *      any transcript size the scorer either scores the WHOLE transcript or fails closed, never a cut one.
 *   F. The bot list: a live bot whose version cannot be read or parsed still lists (200) with its
 *      draft's estimate; the other rows are unaffected.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES
 *
 *  V1. The reader is `createR1MeetStructuredRoundReader(db)` exported by lib/r1/meet/runtime-store.ts,
 *      of type `(db) => ({ roundId, applicationId }) => Promise<boolean>`, given to `ensureBot` as the
 *      optional flow dependency `structuredRound` (orchestrator). It is looked up on the module
 *      namespace at run time, so this file type-checks and runs on main, where every A and B test
 *      fails with "createR1MeetStructuredRoundReader is not exported".
 *  V2. The reader reads `interview_rounds`, `ashby_application_links` and `r1_bot_job_attachments`
 *      (orchestrator). B makes ONE of them fail by giving the reader a client that answers every
 *      request to that table with a database error (or a rejected promise); the store and the flow
 *      keep the normal client. Each B test also checks that the failing table was really asked.
 *  V3. The interviews switch is read from the environment (R1_STRUCTURED_INTERVIEWS).
 *  V4. C: the count reads `r1_meet_bookings` (no migration is allowed, so no new function); "cannot be
 *      read" is made with the bots fake's `failTable` on every `r1_meet_bookings` request. A booking
 *      "has a Recall bot" when `recall_bot_id` is set; a pending booking without one is not counted.
 *  V5. D: the publish-time rewrite is an UPDATE of `r1_bots` (the bots fake's `beforeUpdate` seam
 *      stages the racing save just before the first such update); the column starts at 25, so the
 *      rewrite is required.
 *  V6. E: as r1-structured-notime-assessment.test.ts (T1, T2): `runR1Assessment`, at most 1000 rows
 *      per request. "Reaches the scorer once": the answer text appears exactly once in every prompt
 *      that carries it.
 *  V7. F: the list row's estimate is `estimate_seconds` (as in r1-structured-notime-jobs J3). "Cannot be
 *      read" = the version row the bot points at is missing; "cannot be parsed" = its script fails
 *      ScriptV1.
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import * as meetRuntimeStore from '../lib/r1/meet/runtime-store.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import { resetR1DeepseekRunnerForTests } from '../lib/r1/deepseek-runner.js';
import { ScriptV1, type ScriptV1Value } from '../lib/r1/structured/script.js';
import { estimateScript } from '../lib/r1/structured/estimate.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import {
  ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JOB_1, JWT, seedAttachment, seedBot, seedMapping, seedRound, topic, validScorecard, validScript,
} from './support/r1-bots-fixtures.js';
import { MEET_URL, REALTIME_URL, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';
import {
  SESSION_ID, comp, createFakeModel, noSleep, scorecardFor, scriptWith, structuredSession,
  type FakeModel, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// V1: the reader, found by name at run time
// ─────────────────────────────────────────────────────────────────────────────────────────────

type StructuredRoundReader = (input: { roundId: string; applicationId: string }) => Promise<boolean>;
type ReaderFactory = (db: unknown) => StructuredRoundReader;

function readerFactory(): ReaderFactory {
  const factory = (meetRuntimeStore as unknown as Record<string, unknown>).createR1MeetStructuredRoundReader;
  if (typeof factory !== 'function') {
    throw new Error('createR1MeetStructuredRoundReader is not exported by lib/r1/meet/runtime-store.ts (old API)');
  }
  return factory as ReaderFactory;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A and B: the Meet flow
// ─────────────────────────────────────────────────────────────────────────────────────────────

const STRUCTURED_BOT = '7a000000-0000-4000-8000-0000000000f1';
const STRUCTURED_VERSION = '7b000000-0000-4000-8000-0000000000f1';
const JOB = 'ashby-job-structured-review';

/** Today's exact create body (r1-meet-bot-flow.test.ts `happyBody`). */
function todaysBody(bookingId: string, startAt: string): Record<string, any> {
  return {
    meeting_url: MEET_URL,
    bot_name: 'Lexy',
    join_at: new Date(Date.parse(startAt) - 120_000).toISOString(),
    variant: { google_meet: 'web_4_core' },
    automatic_leave: {
      waiting_room_timeout: 600,
      noone_joined_timeout: 900,
      everyone_left_timeout: { timeout: 90 },
      in_call_not_recording_timeout: 900,
      in_call_recording_timeout: 2700,
      bot_detection: {
        using_participant_events: { timeout: 600, activate_after: 1200 },
        using_participant_names: { matches: ['notetaker', 'recorder', 'assistant'], timeout: 600, activate_after: 7200 },
      },
    },
    recording_config: {
      transcript: null,
      video_mixed_mp4: null,
      meeting_metadata: null,
      participant_events: {},
      start_recording_on: 'participant_join',
      retention: { type: 'timed', hours: 1 },
      realtime_endpoints: [
        { type: 'webhook', url: REALTIME_URL, events: ['participant_events.join', 'participant_events.leave'] },
      ],
    },
    chat: {
      on_bot_join: {
        send_to: 'everyone',
        message: 'Lexy is an AI interviewer from Interview Kickstart. This call is recorded.',
        pin: true,
      },
      on_participant_join: {
        message: 'Lexy is an AI interviewer from Interview Kickstart. This call is recorded.',
        exclude_host: false,
      },
    },
    metadata: { booking_id: bookingId, profile: 'r1_dex_sales' },
  };
}
function structuredBody(bookingId: string, startAt: string): Record<string, any> {
  const body = todaysBody(bookingId, startAt);
  body.automatic_leave.in_call_recording_timeout = 5400;
  return body;
}

interface Booking { id: string; roundId: string; applicationId: string; candidateId: string; startAt: string }

async function pendingBooking(h: R1MeetHarness): Promise<Booking> {
  const created = await h.createBooking({ eventId: fixtureId() });
  h.timeline.length = 0;
  h.requests.length = 0;
  h.logs.length = 0;
  const row = h.db.booking(created.bookingId)!;
  return {
    id: created.bookingId, roundId: row.round_id as string, applicationId: row.ashby_application_id as string,
    candidateId: row.candidate_id as string, startAt: row.start_at as string,
  };
}

/**
 * The booking's job is JOB (its application link); a live structured bot exists; `attached` puts a
 * live attachment of it on JOB; `round` is merged into the booking's round (tie, pin, starts).
 */
function arrange(h: R1MeetHarness, b: Booking, opts: { attached: boolean; round?: Row }): void {
  const t = h.db.tables as unknown as Record<string, Row[]>;
  for (const name of ['r1_bots', 'r1_bot_versions', 'r1_bot_job_attachments']) t[name] ??= [];
  const link = t.ashby_application_links!.find((l) => l.external_application_id === b.applicationId);
  expect(link, 'harness: the booking has no application link').toBeDefined();
  link!.external_job_id = JOB;
  t.ashby_job_mappings!.push({
    id: fixtureId(), provider: 'ashby', external_job_id: JOB, mapping_kind: 'r1_interview', kind: 'r1_interview', status: 'enabled',
    label: 'Job', role_id: null, archived_at: null, created_at: '2029-12-01T00:00:00.000Z',
  });
  t.r1_bots!.push({
    id: STRUCTURED_BOT, name: 'Applied AI screen', bot_type: 'structured', status: 'live', owner_id: fixtureId(), max_minutes: 30,
    role_name: 'Applied AI Engineer', latest_version_id: STRUCTURED_VERSION, archived_at: null,
    created_at: '2029-12-01T00:00:00.000Z', updated_at: '2029-12-01T00:00:00.000Z',
  });
  t.r1_bot_versions!.push({ id: STRUCTURED_VERSION, bot_id: STRUCTURED_BOT, version: 1, created_at: '2029-12-01T00:00:00.000Z' });
  if (opts.attached) {
    t.r1_bot_job_attachments!.push({
      id: fixtureId(), bot_id: STRUCTURED_BOT, provider: 'ashby', external_job_id: JOB, job_label: 'Job',
      attached_by: null, attached_at: '2029-12-01T00:00:00.000Z', detached_at: null, detached_by: null,
    });
  }
  const round = t.interview_rounds!.find((r) => r.id === b.roundId);
  expect(round, 'harness: the booking has no round').toBeDefined();
  Object.assign(round!, { r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null, ...opts.round });
}

async function createWith(h: R1MeetHarness, b: Booking, db: unknown = h.db.client) {
  const deps = { ...h.deps, structuredRound: readerFactory()(db) } as typeof h.deps;
  return ensureBot(deps, b.id, h.meta());
}
const createBodies = (h: R1MeetHarness) => h.requests.filter((r) => r.op === 'create').map((r) => r.body as Record<string, any>);

/** V2: a client whose every request to `table` fails (`error`: a database error; `reject`: a rejected promise). */
function failingClient(h: R1MeetHarness, table: string, mode: 'error' | 'reject', asked: string[]): unknown {
  const base = h.db.client as unknown as { from: (t: string) => unknown; rpc: (...args: unknown[]) => unknown };
  const failure = () => (mode === 'error'
    ? Promise.resolve({ data: null, error: { code: 'XX000', message: 'fake read failure' } })
    : Promise.reject(new Error('fake read failure')));
  const failing = (): unknown => {
    const q: any = new Proxy({}, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'catch' || prop === 'finally') return undefined;
        if (prop === 'then') return (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => failure().then(resolve, reject);
        if (prop === 'maybeSingle' || prop === 'single') return () => failure();
        return () => q;
      },
    });
    return q;
  };
  return {
    rpc: (...args: unknown[]) => base.rpc(...args),
    from: (name: string) => {
      asked.push(name);
      return name === table ? failing() : base.from(name);
    },
  };
}

describe('A. the 90-minute timer only for a booking that will run structured (resolve.ts)', () => {
  beforeEach(() => { vi.stubEnv('R1_STRUCTURED_BUILDER', 'on'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('NEW: a round tied by a recruiter\'s send on a job with NO attachment gets 5400', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: false, round: { r1_bot_id: STRUCTURED_BOT, r1_bot_tie_source: 'send' } });
    await expect(createWith(h, b)).resolves.toMatchObject({ outcome: 'done' });
    expect(createBodies(h)).toEqual([structuredBody(b.id, b.startAt)]);
  });

  it('NEW: a round tied by a send gets 5400 with the interviews switch OFF too (a tied round finishes on its bot)', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: false, round: { r1_bot_id: STRUCTURED_BOT, r1_bot_tie_source: 'send' } });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([structuredBody(b.id, b.startAt)]);
  });

  it('NEW: a job with a live attachment and a round not yet tied gets 5400 while R1_STRUCTURED_INTERVIEWS is on', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: true });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([structuredBody(b.id, b.startAt)]);
  });

  it('NEW: the same booking with the switch OFF gets today\'s exact body (2700)', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: true });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([todaysBody(b.id, b.startAt)]);
  });

  it('NEW: an unpinned round with starts_used > 0 on an attached job (it runs as the mock call) gets today\'s exact body', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: true, round: { starts_used: 1 } });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([todaysBody(b.id, b.startAt)]);
  });

  it('NEW: the same when that started round is also tied to the bot by the job: today\'s exact body', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: true, round: { starts_used: 1, r1_bot_id: STRUCTURED_BOT, r1_bot_tie_source: 'job' } });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([todaysBody(b.id, b.startAt)]);
  });

  it('NEW: a pinned round gets 5400 even with the switch off and no attachment', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, {
      attached: false,
      round: { r1_bot_id: STRUCTURED_BOT, r1_bot_version_id: STRUCTURED_VERSION, r1_bot_resolved_at: '2029-12-30T10:00:00.000Z', r1_bot_tie_source: 'send' },
    });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([structuredBody(b.id, b.startAt)]);
  });

  it('NEW: no structured bot anywhere (job without attachment, round untied): today\'s exact body', async () => {
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    arrange(h, b, { attached: false });
    await createWith(h, b);
    expect(createBodies(h)).toEqual([todaysBody(b.id, b.startAt)]);
  });
});

describe('B. a failing read in the reader never fails the bot creation (fallback 5400)', () => {
  beforeEach(() => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['interview_rounds', 'error'],
    ['ashby_application_links', 'error'],
    ['r1_bot_job_attachments', 'error'],
    ['interview_rounds', 'reject'],
    ['ashby_application_links', 'reject'],
    ['r1_bot_job_attachments', 'reject'],
  ] as const)('NEW: the %s read fails (%s): one create, scheduled, with 5400; no candidate data in the logs', async (table, mode) => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    // Nothing structured: only the fallback can give 5400.
    arrange(h, b, { attached: false });
    const asked: string[] = [];
    await expect(createWith(h, b, failingClient(h, table, mode, asked)))
      .resolves.toEqual({ outcome: 'done', receipt: 'processed', code: 'bot_scheduled' });
    expect(asked, `the reader never read ${table}`).toContain(table);
    expect(createBodies(h)).toEqual([structuredBody(b.id, b.startAt)]);
    expect(h.db.booking(b.id)).toMatchObject({ status: 'bot_scheduled' });
    const logged = JSON.stringify(h.logs);
    for (const value of [b.candidateId, b.applicationId, b.roundId, b.id, JOB, STRUCTURED_BOT]) expect(logged).not.toContain(value);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// C, D, F: the builder API over the bots fake
// ─────────────────────────────────────────────────────────────────────────────────────────────

function errorCode(body: any): string | undefined {
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.error?.code === 'string') return body.error.code;
  if (typeof body?.code === 'string') return body.code;
  return undefined;
}
function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) }, auditSinkOverride: async () => {},
  });
}
function bot(id: string): Row { return botsDb.rows('r1_bots').find((b) => b.id === id) as Row; }
function versionsOf(id: string): Row[] { return botsDb.rows('r1_bot_versions').filter((v) => v.bot_id === id); }

type Kind = 'competency' | 'criteria' | 'open_ended';
type Depth = 'minimal' | 'probing' | 'deep_dive';
const WORDS = ['search', 'billing', 'payments', 'alerts', 'storage', 'routing', 'pricing', 'ranking'];
const D: [Kind, Depth] = ['competency', 'deep_dive'];
function scriptOf(smallTalk: boolean, sections: Array<Array<[Kind, Depth]>>): ScriptV1Value {
  const base = validScript();
  let n = 0;
  return ScriptV1.parse({
    ...base,
    intro: { ...base.intro, small_talk: smallTalk },
    core: {
      sections: sections.map((list, s) => ({
        id: `s_ntsect${String(s + 1).padStart(4, '0')}`,
        title: `Experience with ${WORDS[s]}`,
        goal: 'Learn how the candidate builds production systems.',
        topics: list.map(([kind, depth]) => {
          n += 1;
          const word = WORDS[n - 1]!;
          return topic({
            id: `t_nttopic${String(n).padStart(3, '0')}`, kind, depth, title: `System design for ${word}`,
            question: { mode: 'typed', text: `Tell me about the ${word} system you designed and how you kept it reliable?`, from_sha: null },
          });
        }),
      })),
    },
    wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' },
  });
}
/** 2700 s. */
const S_2700 = () => scriptOf(true, [[D, D], [D, D], [D, D]]);
/** 2710 s. */
const S_2710 = () => scriptOf(true, [[D, D], [D, D], [D], [D]]);

function botsWorld(arrangeTables: (tables: Record<string, Row[]>) => void): void {
  const tables: Record<string, Row[]> = { audit_events: [] };
  arrangeTables(tables);
  botsDb.reset(tables);
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
}

const ROUND_TIED_A = 'f0000000-0000-4000-8000-0000000000c1';
const ROUND_UNTIED_BOT = 'f0000000-0000-4000-8000-0000000000c2';
const ROUND_UNTIED_PENDING = 'f0000000-0000-4000-8000-0000000000c3';

/** A Meet booking of the round (seedRound made it) with a Recall bot already created, or still pending. */
function withRecallBot(tables: Record<string, Row[]>, roundId: string, hasBot: boolean): void {
  const booking = tables.r1_meet_bookings!.find((b) => b.round_id === roundId)!;
  Object.assign(booking, {
    status: hasBot ? 'bot_scheduled' : 'pending', reason: 'eligible', recall_bot_id: hasBot ? fixtureId() : null,
    start_at: '2099-01-02T10:00:00.000Z', end_at: '2099-01-02T10:45:00.000Z', source: 'ashby', updated_at: '2026-12-10T10:05:00.000Z',
  });
}

describe('C. booked_before_attach (R2.5)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  // Ruling after the build: a booking re-tied from the replaced bot cannot be told apart from a newly
  // tied one with what the attach knows (jobs.ts, `bookedBeforeAttach`), so on a replace the count may
  // name interviews that already have the long timer. It must stay a whole number and never block.
  it('NEW: replacing structured bot A by B still attaches, and the count is a whole number of 0 or more (documented over-count)', async () => {
    botsWorld((t) => {
      seedBot(t, { id: BOT_A, owner: INT1.id, name: 'First screen', status: 'live' });
      seedBot(t, { id: BOT_B, owner: INT2.id, name: 'Second screen', status: 'live' });
      seedMapping(t, JOB_1);
      seedAttachment(t, BOT_A, JOB_1);
      seedRound(t, ROUND_TIED_A, JOB_1, { channel: 'meet', r1_bot_id: BOT_A, r1_bot_tie_source: 'job' });
      withRecallBot(t, ROUND_TIED_A, true);
    });
    const res = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_B}/jobs`).set(AUTH).send({ external_job_id: JOB_1, replace: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Number.isInteger(res.body.booked_before_attach)).toBe(true);
    expect(res.body.booked_before_attach).toBeGreaterThanOrEqual(0);
    expect(res.body.booked_before_attach).toBeLessThanOrEqual(1);
  });

  it('NEW: a booking whose Recall bot was created while the job had no structured bot is counted; a pending one is not', async () => {
    botsWorld((t) => {
      seedBot(t, { id: BOT_B, owner: INT2.id, name: 'Second screen', status: 'live' });
      seedMapping(t, JOB_1);
      seedRound(t, ROUND_UNTIED_BOT, JOB_1, { channel: 'meet' });
      withRecallBot(t, ROUND_UNTIED_BOT, true);
      seedRound(t, ROUND_UNTIED_PENDING, JOB_1, { channel: 'meet' });
      withRecallBot(t, ROUND_UNTIED_PENDING, false);
    });
    const res = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_B}/jobs`).set(AUTH).send({ external_job_id: JOB_1 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.booked_before_attach).toBe(1);
  });

  it('NEW: when the count cannot be read the attach still answers 201 with booked_before_attach: null, and the job is attached', async () => {
    botsWorld((t) => {
      seedBot(t, { id: BOT_B, owner: INT2.id, name: 'Second screen', status: 'live' });
      seedMapping(t, JOB_1);
      seedRound(t, ROUND_UNTIED_BOT, JOB_1, { channel: 'meet' });
      withRecallBot(t, ROUND_UNTIED_BOT, true);
    });
    botsDb.failTable.add('r1_meet_bookings:*');
    const res = await request(appFor(ADMIN)).post(`/api/r1-bots/${BOT_B}/jobs`).set(AUTH).send({ external_job_id: JOB_1 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toHaveProperty('booked_before_attach', null);
    expect(botsDb.rows('r1_bot_job_attachments').filter((a) => a.external_job_id === JOB_1 && a.detached_at == null).map((a) => a.bot_id)).toEqual([BOT_B]);
  });
});

describe('D. a save racing the publish-time rewrite of max_minutes (R2.1)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('NEW: the loser gets 409 revision_conflict; the racing save is kept; nothing is published with a value other than 30', async () => {
    botsWorld((t) => {
      seedBot(t, { id: BOT_A, owner: INT1.id, name: 'Older screen', status: 'draft', revision: 4, settings: { max_minutes: 25 } });
    });
    const racing = validScript();
    racing.core.sections[0]!.title = 'Saved during the publish';
    let raced = false;
    let racedRevision = 0;
    botsDb.beforeUpdate = (table) => {
      if (table !== 'r1_bots' || raced) return;
      raced = true;
      const row = bot(BOT_A);
      racedRevision = (row.draft_revision as number) + 1;
      Object.assign(row, { draft_revision: racedRevision, draft_script: racing, draft_scorecard: validScorecard(racing), max_minutes: 30, draft_valid: true });
    };
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/publish`).set(AUTH).send({ revision: 4, go_live: true });
    expect(raced, 'the publish never updated r1_bots (no rewrite of max_minutes to 30)').toBe(true);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(errorCode(res.body)).toBe('revision_conflict');
    const after = bot(BOT_A);
    expect(after.draft_script).toEqual(racing);
    expect(after.draft_revision).toBe(racedRevision);
    expect(after.max_minutes).toBe(30);
    expect(versionsOf(BOT_A)).toEqual([]);
    for (const version of botsDb.rows('r1_bot_versions')) expect(version.spoken.max_minutes).toBe(30);
  });

  it('NEW: without a race the same publish succeeds with spoken.max_minutes 30 (the rewrite itself works)', async () => {
    botsWorld((t) => {
      seedBot(t, { id: BOT_A, owner: INT1.id, name: 'Older screen', status: 'draft', revision: 4, settings: { max_minutes: 25 } });
    });
    const res = await request(appFor(INT1)).post(`/api/r1-bots/${BOT_A}/publish`).set(AUTH).send({ revision: bot(BOT_A).draft_revision, go_live: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(versionsOf(BOT_A).map((v) => v.spoken.max_minutes)).toEqual([30]);
  });
});

describe('F. the bot list survives a version it cannot read or parse (R2.8)', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const BOT_BROKEN = 'b0000000-0000-4000-8000-0000000000f1';
  const BOT_MISSING = 'b0000000-0000-4000-8000-0000000000f2';
  const BOT_FINE = 'b0000000-0000-4000-8000-0000000000f3';
  const BOT_NEVER = 'b0000000-0000-4000-8000-0000000000f4';
  const SMALL = 490;

  function seedLive(t: Record<string, Row[]>, id: string, name: string, published: ScriptV1Value, draft: ScriptV1Value): Row {
    const row = seedBot(t, { id, owner: INT1.id, name, status: 'live', script: published });
    row.draft_script = draft;
    row.draft_scorecard = validScorecard(draft);
    return row;
  }

  async function rows(): Promise<Map<string, Row>> {
    const res = await request(appFor(INT1)).get('/api/r1-bots').set(AUTH);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return new Map((res.body.bots as Row[]).map((row) => [String(row.id), row]));
  }

  it('sanity: the estimates', () => {
    expect(estimateScript(S_2700()).total_seconds).toBe(2700);
    expect(estimateScript(S_2710()).total_seconds).toBe(2710);
    expect(estimateScript(validScript()).total_seconds).toBe(SMALL);
  });

  it('NEW: a version whose script does not parse: 200, that row shows its draft (2700); the others are unaffected', async () => {
    botsWorld((t) => {
      seedLive(t, BOT_BROKEN, 'Broken screen', S_2710(), S_2700());
      seedLive(t, BOT_FINE, 'Fine screen', S_2710(), validScript());
      seedBot(t, { id: BOT_NEVER, owner: INT2.id, name: 'Never published', status: 'draft', script: S_2700() });
      const version = t.r1_bot_versions!.find((v) => v.bot_id === BOT_BROKEN)!;
      version.script = { schema: 1, broken: true };
    });
    const list = await rows();
    expect(list.get(BOT_BROKEN)!.estimate_seconds).toBe(2700);
    expect(list.get(BOT_FINE)!.estimate_seconds).toBe(2710);
    expect(list.get(BOT_NEVER)!.estimate_seconds).toBe(2700);
  });

  it('NEW: a version row that cannot be read (missing): 200, that row shows its draft (490); the others are unaffected', async () => {
    botsWorld((t) => {
      seedLive(t, BOT_MISSING, 'Missing screen', S_2710(), validScript());
      seedLive(t, BOT_FINE, 'Fine screen', S_2710(), validScript());
      seedBot(t, { id: BOT_NEVER, owner: INT2.id, name: 'Never published', status: 'draft', script: S_2700() });
      t.r1_bot_versions = t.r1_bot_versions!.filter((v) => v.bot_id !== BOT_MISSING);
    });
    const list = await rows();
    expect(list.get(BOT_MISSING)!.estimate_seconds).toBe(SMALL);
    expect(list.get(BOT_FINE)!.estimate_seconds).toBe(2710);
    expect(list.get(BOT_NEVER)!.estimate_seconds).toBe(2700);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// E: the paged transcript read
// ─────────────────────────────────────────────────────────────────────────────────────────────

const PAGE = 1000;
const FIRST = comp('ntrevfirst', 'probing');
const LAST = comp('ntrevlast', 'probing');
type Client = StructuredWorld['db']['client'];

/** Two scored topics after `openingLines` extra Lexy lines: `openingLines + 10` transcript rows in all. */
function interviewOf(openingLines: number): StructuredWorld {
  return structuredSession({
    script: scriptWith({ sections: [{ name: 'ntrevsec', topics: [FIRST, LAST] }], closing: [] }),
    scorecard: scorecardFor([FIRST.id, LAST.id]),
    extraBotTurns: Array.from({ length: openingLines }, (_, i) => ({ phase: 'opening' as const, text: `Lexy opening remark ${i + 1} of the long call.` })),
  });
}
function runScoring(model: FakeModel, client: Client) {
  return runR1Assessment(SESSION_ID, { client, infer: model.infer, now: model.now, sleep: noSleep } as Parameters<typeof runR1Assessment>[1]);
}

/**
 * PostgREST's 1000-row cap on transcript reads; with `overlap`, every non-empty transcript answer
 * after the first starts with a copy of the previous answer's last row (a row served twice).
 */
function pagedClient(world: StructuredWorld, opts: { overlap: boolean }, stats: { requests: number; served: number[] }): Client {
  const base = world.db.client;
  let previousLast: Row | null = null;
  const wrap = (inner: any): any => {
    const proxy: any = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => target.then((result: { data: unknown; error: unknown }) => {
            stats.requests += 1;
            let data = Array.isArray(result.data) ? (result.data as Row[]).slice(0, PAGE) : result.data;
            if (Array.isArray(data) && data.length > 0) {
              const last = data[data.length - 1] as Row;
              if (opts.overlap && previousLast !== null) data = [{ ...previousLast }, ...data];
              previousLast = last;
              stats.served.push((data as Row[]).length);
            }
            return resolve({ ...result, data });
          }, reject);
        }
        const value = target[prop];
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          return out === target ? proxy : out;
        };
      },
    });
    return proxy;
  };
  return { rpc: base.rpc, from: (table: string) => (table === 'transcript_turns' ? wrap(base.from(table)) : base.from(table)) };
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;
const verdicts = (world: StructuredWorld) => world.db.rpcCalls.filter((c) => c.fn === 'r1_apply_status_effect' && c.args.p_recommendation !== 'human_review');

describe('E. the paged transcript read (R2.4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.DEEPSEEK_API_KEY;
    resetR1DeepseekRunnerForTests();
  });

  it('NEW: a row served on two pages (late turns arrived during the read) reaches the scorer once', async () => {
    // The last topic's answer is row 1000: the last row of page 1 and, served again, the first of page 2.
    const world = interviewOf(992);
    const answer = world.topicTurns.get(LAST.id)!;
    expect(answer.answers[0]).toBe(PAGE);
    expect(world.turns.length).toBeGreaterThan(PAGE);
    const model = createFakeModel(world);
    const stats = { requests: 0, served: [] as number[] };
    await runScoring(model, pagedClient(world, { overlap: true }, stats));
    expect(stats.served.length, 'the transcript was read in one request: nothing was served twice').toBeGreaterThan(1);
    const carrying = model.calls.filter((c) => c.prompt.includes(answer.answerTexts[0]!));
    expect(carrying.length).toBeGreaterThan(0);
    for (const call of carrying) expect(occurrences(call.prompt, answer.answerTexts[0]!)).toBe(1);
    const firstAnswer = world.topicTurns.get(FIRST.id)!.answerTexts[0]!;
    expect(model.calls.some((c) => c.prompt.includes(firstAnswer))).toBe(true);
  });

  it.each([1000, 2000, 5000, 5001, 10000])('a transcript of %i rows is scored whole or not at all, never cut', async (rows) => {
    const world = interviewOf(rows - 10);
    expect(world.turns.length).toBe(rows);
    const lastAnswer = world.topicTurns.get(LAST.id)!.answerTexts[0]!;
    const model = createFakeModel(world);
    const stats = { requests: 0, served: [] as number[] };
    const outcome = await runScoring(model, pagedClient(world, { overlap: false }, stats)).then(
      () => 'resolved' as const,
      () => 'threw' as const,
    );
    if (model.calls.length === 0) {
      // Failed closed: no verdict either.
      expect(verdicts(world)).toEqual([]);
    } else {
      // Scored: the whole transcript, so the last answer (the last rows) reached the model.
      expect(outcome).toBe('resolved');
      expect(model.calls.some((c) => c.prompt.includes(lastAnswer)), `scored a cut transcript of ${rows} rows`).toBe(true);
    }
  }, 60_000);
});
