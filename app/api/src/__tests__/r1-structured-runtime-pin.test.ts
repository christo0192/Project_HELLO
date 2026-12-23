/**
 * Slice S6 (structured Lexy bots, API runtime): the pin before admission, on both admissions (the
 * browser start `POST /api/r1/attempts` and the Meet bridge admission in `POST /api/r1/meet/exchange`),
 * and every entry path in every state of the two switches (design v3 2.5, 2.6, 3.4 "Where the pin
 * happens" steps 1 to 6, 3.6, 8.1, 10.3; 9.1 S6 "Pin before admission").
 *
 *  - An `ok` pin, then admission. Any other pin answer, an error answer or a thrown call refuses with
 *    503 BEFORE admission: no start spent, no session, nothing written.
 *  - A tied round pins whatever the switches say (ruling Q16: off never strands a booked candidate);
 *    an untied round of an attached job pins only with the interviews switch on; the builder switch
 *    changes nothing here.
 *  - A pinned round keeps its version after the bot publishes again, is taken offline or archived.
 *  - End to end: a structured round's worker gets the structured body, never the mock call; a
 *    role-play round's worker gets today's body, never the structured one.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ db: { current: null as any }, startRecording: vi.fn() }));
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

import { getAuditSink, setAuditSink } from '../lib/audit.js';
import { r1InternalRouter } from '../routes/r1.js';
import type { R1CandidateDeps } from '../routes/r1-candidate.js';
import {
  LINK, MEET_TICKET, NOW, ROUND, WORKER_SECRET, addMeetBooking, buildHarness, grantConsent, seedMeetRound,
} from './support/r1-candidate-harness.js';
import {
  BOT, JOB, OTHER_BOT, OTHER_JOB, SWITCH_STATES, V1, V2, addBot, attachJob, createRuntimeDb, linkApplication, pin,
  publishAgain, round, runtimeTables, setSwitches, switchLabel, tie, versionRow,
  type Row, type RuntimeDb, type SwitchState, type Tables,
} from './support/r1-structured-runtime-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names the design does not fix; one place to align them)
//  A1. The pin is the RPC `r1_structured_pin_round({ p_round_id, p_bot_id, p_now })` and the untied
//      lookup `r1_structured_bot_for_round({ p_round_id })` (0233 §6); a refusal of either is 503
//      `{ error: 'service_unavailable' }` (3.4 step 6). On the Meet bridge the refusal comes after
//      the ticket claim, so it carries no retry hint (the bridge's own rule for a spent ticket).
//  A2. A round already pinned may be asked again (`ok`, `already: true`) or not asked at all; either
//      way it is admitted on its pinned version.
//  A3. A public booking (`/book`, the partner product) reaches admission through the same Meet
//      bridge as an Ashby Meet schedule (design 3.6: "creation unchanged; same tie and pin"); its
//      round is told apart here only by its own booking and application.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'BROWSER_LIVEKIT_TARGET', 'R1_MEET_ENABLED', 'R1_STAGED_ROLEPLAY_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};
let originalSink: ReturnType<typeof getAuditSink>;
const PIN = 'r1_structured_pin_round';
const LOOKUP = 'r1_structured_bot_for_round';
const ADMIT = 'r1_admit_attempt';

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
  delete process.env.BROWSER_LIVEKIT_TARGET;
  delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
  setSwitches({ builder: 'on', interviews: 'on' });
  mocks.startRecording.mockReset();
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  setAuditSink(originalSink);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

type Path = 'browser' | 'meet';
interface World { db: RuntimeDb; tables: Tables; start: () => Promise<request.Response>; context: (capabilities?: string[]) => Promise<request.Response> }

/**
 * The seeded round (consent granted) on `path`, a live BOT (v1) attached to JOB, and whatever
 * `arrange` adds. A Meet round has one armed booking whose application belongs to `job`.
 */
function world(path: Path, arrange: (t: Tables) => void, job: string | null = null): World {
  const tables = runtimeTables();
  addBot(tables);
  attachJob(tables, BOT, JOB);
  if (path === 'meet') {
    seedMeetRound(tables);
    addMeetBooking(tables);
    if (job) linkApplication(tables, job);
  } else {
    grantConsent(tables);
  }
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  const h = buildHarness(tables, { db: db.client as unknown as R1CandidateDeps['db'], meetEnabled: () => true });
  const internal = express();
  internal.use(express.json());
  internal.use('/api/internal/r1', r1InternalRouter);
  return {
    db, tables,
    start: () => (path === 'meet'
      ? request(h.app).post('/api/r1/meet/exchange').send({ ticket: MEET_TICKET })
      : request(h.app).post('/api/r1/attempts').send({ token: LINK })),
    context: async (capabilities = ['structured_v1']) => {
      // The worker asks once the session it was dispatched to is live.
      const session = tables.call_sessions![tables.call_sessions!.length - 1]!;
      session.status = 'waiting';
      return request(internal).post('/api/internal/r1/context').set('authorization', `Bearer ${WORKER_SECRET}`)
        .send({ room: session.external_call_id, capabilities });
    },
  };
}

const admitted: Record<Path, number> = { browser: 201, meet: 202 };
const rpcOrder = (db: RuntimeDb) => db.calls.flatMap((c) => (c.t === 'rpc' ? [c.fn] : []));
const structuredRpcs = (db: RuntimeDb) => rpcOrder(db).filter((fn) => fn.startsWith('r1_structured_'));

function expectAdmittedOn(w: World, path: Path, response: request.Response, versionId: string | null): void {
  expect(response.status, response.text).toBe(admitted[path]);
  expect(w.db.rpcCalls(ADMIT)).toHaveLength(1);
  expect(round(w.tables).starts_used).toBe(1);
  expect(round(w.tables).r1_bot_version_id ?? null).toBe(versionId);
}

function expectRefusedBeforeAdmission(w: World, response: request.Response): void {
  expect(response.status, response.text).toBe(503);
  expect(response.body.error).toBe('service_unavailable');
  expect(w.db.rpcCalls(ADMIT)).toEqual([]);
  expect(round(w.tables).starts_used).toBe(0);
  expect(w.tables.call_sessions!.filter((s) => s.interview_round_id === ROUND)).toEqual([]);
  expect(w.tables.interview_round_attempts).toEqual([]);
  expect(round(w.tables)).toMatchObject({ r1_bot_version_id: null, r1_bot_resolved_at: null });
}

describe('an ok pin, then admission', () => {
  for (const path of ['browser', 'meet'] as const) {
    it(`${path}: a tied round is pinned to its bot's latest version just before admission`, async () => {
      const w = world(path, (t) => { tie(t, BOT, path === 'meet' ? 'job' : 'send'); });
      const response = await w.start();
      expectAdmittedOn(w, path, response, V1);
      const order = rpcOrder(w.db);
      expect(order.indexOf(PIN)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(PIN)).toBeLessThan(order.indexOf(ADMIT));
      expect(w.db.rpcCalls(PIN)).toEqual([{ p_round_id: ROUND, p_bot_id: BOT, p_now: expect.any(String) }]);
      expect(Math.abs(Date.parse(String(w.db.rpcCalls(PIN)[0]!.p_now)) - NOW)).toBeLessThan(5 * 60_000);
      expect(round(w.tables)).toMatchObject({ r1_bot_id: BOT, r1_bot_version_id: V1 });
    });
  }
});

describe('every other pin answer refuses with 503 before admission, spends no start and writes nothing', () => {
  const answers: Array<[string, () => unknown]> = [
    ['bot_mismatch', () => ({ status: 'bot_mismatch', bot_id: OTHER_BOT })],
    ['bot_not_found', () => ({ status: 'bot_not_found' })],
    ['bot_not_live (any unknown word)', () => ({ status: 'bot_not_live' })],
    ['bot_has_no_version', () => ({ status: 'bot_has_no_version' })],
    ['round_started', () => ({ status: 'round_started' })],
    ['round_not_live', () => ({ status: 'round_not_live' })],
    ['round_expired', () => ({ status: 'round_expired' })],
    ['already_pinned to another bot', () => ({ status: 'already_pinned', bot_id: OTHER_BOT, version_id: V2 })],
    ['invalid_request', () => ({ status: 'invalid_request' })],
    ['round_not_found', () => ({ status: 'round_not_found' })],
    ['an answer with no status', () => ({})],
    ['a null answer', () => null],
    ['an error answer', () => ({ __error: { message: 'deadlock detected' } })],
    ['a thrown call', () => { throw new Error('connection reset'); }],
  ];
  for (const path of ['browser', 'meet'] as const) {
    for (const [label, answer] of answers) {
      it(`${path}: ${label}`, async () => {
        const w = world(path, (t) => { tie(t, BOT, 'send'); });
        w.db.rpc[PIN] = answer as never;
        const response = await w.start();
        expectRefusedBeforeAdmission(w, response);
        expect(w.db.rpcCalls(PIN)).toHaveLength(1);
      });
    }
  }

  it('the refusal holds in every switch state (the pin of a tied round is always read)', async () => {
    for (const state of SWITCH_STATES) {
      setSwitches(state);
      const w = world('browser', (t) => { tie(t); });
      w.db.rpc[PIN] = () => ({ status: 'bot_has_no_version' });
      expectRefusedBeforeAdmission(w, await w.start());
    }
  });
});

describe('which rounds pin, in every switch state (ruling Q16, 3.4 steps 1 to 5)', () => {
  for (const state of SWITCH_STATES) {
    const on = state.interviews === 'on';
    describe(switchLabel(state), () => {
      beforeEach(() => { setSwitches(state); });

      it('browser start of a round tied by a dashboard send: pinned and admitted', async () => {
        const w = world('browser', (t) => { tie(t, BOT, 'send'); });
        expectAdmittedOn(w, 'browser', await w.start(), V1);
      });

      it('Ashby Meet schedule, round tied by the attachment or the sweep: pinned and admitted', async () => {
        const w = world('meet', (t) => { tie(t, BOT, 'job'); }, JOB);
        expectAdmittedOn(w, 'meet', await w.start(), V1);
      });

      it(`Ashby Meet schedule, untied round of an attached job: ${on ? 'found, pinned and admitted' : 'admitted as the mock call (known limitation 10.3)'}`, async () => {
        const w = world('meet', () => undefined, JOB);
        const response = await w.start();
        expectAdmittedOn(w, 'meet', response, on ? V1 : null);
        expect(structuredRpcs(w.db)).toEqual(on ? [LOOKUP, PIN] : []);
      });

      it(`public booking, untied round of an attached job: ${on ? 'pinned' : 'the mock call'}`, async () => {
        const w = world('meet', (t) => {
          const booking = t.r1_meet_bookings![0]!;
          booking.objective_profile = 'r1_dex_sales';
          booking.ashby_application_id = '73000000-0000-4000-8000-0000000000aa';
          linkApplication(t, JOB, '73000000-0000-4000-8000-0000000000aa');
        });
        expectAdmittedOn(w, 'meet', await w.start(), on ? V1 : null);
      });

      it('Meet round of a job with no bot: the mock call, no pin', async () => {
        const w = world('meet', () => undefined, OTHER_JOB);
        expectAdmittedOn(w, 'meet', await w.start(), null);
        expect(rpcOrder(w.db)).not.toContain(PIN);
      });

      it('browser start of an untied round (no booking): the mock call, no pin', async () => {
        const w = world('browser', () => undefined);
        expectAdmittedOn(w, 'browser', await w.start(), null);
        expect(rpcOrder(w.db)).not.toContain(PIN);
        expect(structuredRpcs(w.db)).toEqual(on ? [LOOKUP] : []);
      });

      it('a round already pinned is admitted on its pinned version', async () => {
        const w = world('browser', (t) => { pin(t, BOT, V1); });
        expectAdmittedOn(w, 'browser', await w.start(), V1);
      });

      it('an unpinned round with a start already spent stays the mock call: no lookup, no pin', async () => {
        const w = world('browser', (t) => { tie(t); round(t).starts_used = 1; });
        const response = await w.start();
        expect(response.status).toBe(201);
        expect(structuredRpcs(w.db)).toEqual([]);
        expect(round(w.tables).r1_bot_version_id ?? null).toBeNull();
      });
    });
  }
});

describe('a pinned round keeps its version (ruling Q6)', () => {
  for (const [label, change] of [
    ['the bot published v2', (t: Tables) => { publishAgain(t, BOT, versionRow(V2, BOT, 2)); }],
    ['the bot was taken offline', (t: Tables) => { publishAgain(t, BOT, versionRow(V2, BOT, 2)); t.r1_bots![0]!.status = 'draft'; }],
    ['the bot was archived', (t: Tables) => { Object.assign(t.r1_bots![0]!, { status: 'archived', archived_at: new Date(NOW).toISOString() }); }],
    ['the bot was detached from its job', (t: Tables) => { t.r1_bot_job_attachments![0]!.detached_at = new Date(NOW).toISOString(); }],
  ] as const) {
    for (const state of [{ builder: 'off', interviews: 'off' }, { builder: 'on', interviews: 'on' }] as SwitchState[]) {
      it(`${label} (${switchLabel(state)}): admitted on v1, and the worker gets v1`, async () => {
        setSwitches(state);
        const w = world('meet', (t) => { pin(t, BOT, V1); change(t); }, JOB);
        const response = await w.start();
        expectAdmittedOn(w, 'meet', response, V1);
        expect(round(w.tables).r1_bot_id).toBe(BOT);
        const context = await w.context();
        expect(context.status, context.text).toBe(200);
        expect(context.body.structured.bot_version_id).toBe(V1);
      });
    }
  }

  it('an offline or archived bot still finishes the rounds tied to it (a tied round pins to its own bot)', async () => {
    for (const status of ['draft', 'archived'] as const) {
      const w = world('browser', (t) => {
        tie(t);
        Object.assign(t.r1_bots![0]!, { status, archived_at: status === 'archived' ? new Date(NOW).toISOString() : null });
      });
      expectAdmittedOn(w, 'browser', await w.start(), V1);
    }
  });
});

describe('end to end: never the mock call for a structured round, never the reverse', () => {
  for (const state of SWITCH_STATES) {
    it(`${switchLabel(state)}: a tied round's worker gets the structured body; an untied browser round's worker gets today's`, async () => {
      setSwitches(state);
      const structured = world('browser', (t) => { tie(t); });
      expect((await structured.start()).status).toBe(201);
      const tiedContext = await structured.context();
      expect(tiedContext.status, tiedContext.text).toBe(200);
      expect(tiedContext.body.interview_mode).toBe('structured_v1');
      expect(tiedContext.body.structured.bot_version_id).toBe(V1);

      const rolePlay = world('browser', () => undefined);
      expect((await rolePlay.start()).status).toBe(201);
      const plainContext = await rolePlay.context();
      expect(plainContext.status).toBe(200);
      expect(plainContext.body).not.toHaveProperty('interview_mode');
      expect(plainContext.body).not.toHaveProperty('structured');
    });
  }

  it('a structured round with an old worker is refused with the start given back, so the candidate can start again', async () => {
    const w = world('browser', (t) => { tie(t); });
    expect((await w.start()).status).toBe(201);
    expect(round(w.tables).starts_used).toBe(1);
    const refused = await w.context([] as string[]);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: 'r1_structured_worker_missing' });
    expect(round(w.tables).starts_used).toBe(0);
    expect(round(w.tables).r1_bot_version_id).toBe(V1);
  });
});

describe('the lookup of an untied round is read only', () => {
  it('switch on: r1_structured_bot_for_round answering null is the mock call, with no pin and no write by S6', async () => {
    const w = world('meet', () => undefined, OTHER_JOB);
    w.db.rpc[LOOKUP] = () => null;
    const response = await w.start();
    expectAdmittedOn(w, 'meet', response, null);
    expect(w.db.rpcCalls(LOOKUP)).toEqual([{ p_round_id: ROUND }]);
    expect(rpcOrder(w.db)).not.toContain(PIN);
    const roundWrites = w.db.writes().filter((write) => write.table === 'interview_rounds' || write.table.startsWith('r1_bot') || write.table.startsWith('r1_structured') || write.table === 'r1_round_preparations');
    expect(roundWrites).toEqual([]);
  });

  it('switch on: a lookup that names a bot is pinned to exactly that bot', async () => {
    const w = world('meet', () => undefined, JOB);
    const response = await w.start();
    expectAdmittedOn(w, 'meet', response, V1);
    expect(w.db.rpcCalls(PIN)).toEqual([{ p_round_id: ROUND, p_bot_id: BOT, p_now: expect.any(String) }]);
    expect((round(w.tables) as Row).r1_bot_id).toBe(BOT);
  });
});
