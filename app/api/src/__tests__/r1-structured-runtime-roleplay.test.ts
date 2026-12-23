/**
 * Slice S6 (structured Lexy bots, API runtime): the role-play R1 ("mock call") is unchanged
 * (design v3 3.4 "not pinned: today's body, byte for byte; no extra request, no write", 3.7, 8.4;
 * 9.1 S6 "Role-play start path unchanged (V2-M3)" and "role-play body byte-identical").
 *
 * The fixture `fixtures/r1-structured-runtime-roleplay-main.json` was recorded from main (plus the
 * builder API and scoring slices, before S6) by running this file with
 * `R1_S6_ROLEPLAY_SNAPSHOT=write`. For each request of a role-play round it holds the answer and
 * EVERY database call the request made, in order. With S6 in place:
 *  - interviews switch off (unset, `off`, and with the builder switch on or off): the answers and the
 *    calls are identical, except that a read may name more columns (never fewer);
 *  - interviews switch on: identical too, except that a browser start and a Meet admission of an
 *    unstarted round make exactly ONE extra call, the read-only `r1_structured_bot_for_round`, before
 *    admission, and no write; a round with a start already spent makes no extra call;
 *  - the worker context body is byte-identical in every state, with or without the capability.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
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
import { r1InternalRouter, r1Router } from '../routes/r1.js';
import type { R1CandidateDeps } from '../routes/r1-candidate.js';
import {
  CANDIDATE, LINK, MEET_TICKET, ROUND, WORKER_SECRET, addMeetBooking, buildHarness, grantConsent, seedMeetRound,
} from './support/r1-candidate-harness.js';
import {
  BOT, OTHER_JOB, OWNER, STRANGER, SWITCH_STATES, WORKER_ROOM, addBot, addStartedSession, attachJob, comparableCalls,
  createRuntimeDb, linkApplication, normalize, round, runtimeTables, selectsCovered, setSwitches, switchLabel,
  type CallRecord, type RuntimeDb, type SwitchState, type Tables,
} from './support/r1-structured-runtime-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names the design does not fix; one place to align them)
//  A1. The read-only call is the RPC `r1_structured_bot_for_round` with `{ p_round_id }` (0233 §6).
//  A2. "Identical calls" compares every `from()` chain (table, filters, modifiers, write payloads) and
//      every RPC with its arguments, after random values (nonces, tokens, digests, generated ids,
//      timestamps) are replaced by placeholders. The select lists are compared separately: each read
//      may gain columns or an embed (design 3.4: "three more columns", "one embedded column"), never
//      lose one.
//  A3. The worker sends `capabilities: ['structured_v1']` in the context request (3.4).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'r1-structured-runtime-roleplay-main.json');
const WRITE = process.env.R1_S6_ROLEPLAY_SNAPSHOT === 'write';
const READ_ONLY_PIN_CALL = 'r1_structured_bot_for_round';
const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'BROWSER_LIVEKIT_TARGET', 'R1_MEET_ENABLED', 'R1_STAGED_ROLEPLAY_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};
let originalSink: ReturnType<typeof getAuditSink>;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
  delete process.env.BROWSER_LIVEKIT_TARGET;
  delete process.env.R1_MEET_ENABLED;
  delete process.env.R1_STAGED_ROLEPLAY_ENABLED;
  mocks.startRecording.mockReset();
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  setAuditSink(originalSink);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

interface World {
  db: RuntimeDb;
  tables: Tables;
  candidateApp: express.Express;
  staff: (role: 'admin' | 'interviewer' | 'viewer', id: string) => express.Express;
  internal: express.Express;
}

/** One world per request: the role-play round, plus a live structured bot attached to ANOTHER job. */
function world(arrange: (tables: Tables) => void = () => undefined): World {
  const tables = runtimeTables();
  addBot(tables);
  attachJob(tables, BOT);
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  const h = buildHarness(tables, { db: db.client as unknown as R1CandidateDeps['db'], meetEnabled: () => true });
  const staff = (role: 'admin' | 'interviewer' | 'viewer', id: string) => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).authUser = { id, appRole: role, active: true };
      next();
    });
    app.use('/api', r1Router);
    return app;
  };
  const internal = express();
  internal.use(express.json());
  internal.use('/api/internal/r1', r1InternalRouter);
  return { db, tables, candidateApp: h.app, staff, internal };
}

interface Case {
  name: string;
  /** Only in these interview-switch states (the body names a bot, which the switch on uses). */
  offOnly?: boolean;
  /** With the interviews switch on, the one read-only call is added before admission. */
  admits?: boolean;
  arrange?: (tables: Tables) => void;
  run: (w: World) => Promise<request.Response>;
}

const contextBody = (capabilities?: unknown) => ({ room: WORKER_ROOM, ...(capabilities === undefined ? {} : { capabilities }) });

const CASES: Case[] = [
  {
    name: 'send',
    run: (w) => request(w.staff('interviewer', OWNER)).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true }),
  },
  {
    // With the interviews switch off the bot is ignored and today's call is made byte for byte (3.2).
    name: 'send with r1_bot_id',
    offOnly: true,
    run: (w) => request(w.staff('interviewer', OWNER)).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send({ india_location_attested: true, r1_bot_id: BOT }),
  },
  {
    name: 'candidate rounds list',
    run: (w) => request(w.staff('viewer', STRANGER)).get(`/api/candidates/${CANDIDATE}/interview-rounds`),
  },
  {
    name: 'interviews queue',
    run: (w) => request(w.staff('admin', STRANGER)).get('/api/interview-rounds'),
  },
  {
    name: 'status',
    run: (w) => request(w.candidateApp).post('/api/r1/status').send({ token: LINK }),
  },
  {
    name: 'browser start',
    admits: true,
    arrange: (t) => { grantConsent(t); },
    run: (w) => request(w.candidateApp).post('/api/r1/attempts').send({ token: LINK }),
  },
  {
    // A round that already ran as the mock call stays the mock call and never asks (3.4 step 2, 3.7).
    name: 'browser start after a spent start',
    arrange: (t) => { grantConsent(t); round(t).starts_used = 1; },
    run: (w) => request(w.candidateApp).post('/api/r1/attempts').send({ token: LINK }),
  },
  {
    name: 'worker context',
    arrange: (t) => { addStartedSession(t); },
    run: (w) => request(w.internal).post('/api/internal/r1/context').set('authorization', `Bearer ${WORKER_SECRET}`).send(contextBody()),
  },
  {
    name: 'worker context with the capability',
    arrange: (t) => { addStartedSession(t); },
    run: (w) => request(w.internal).post('/api/internal/r1/context').set('authorization', `Bearer ${WORKER_SECRET}`).send(contextBody(['structured_v1'])),
  },
  {
    name: 'Meet exchange (admission)',
    admits: true,
    arrange: (t) => { seedMeetRound(t); addMeetBooking(t); linkApplication(t, OTHER_JOB); },
    run: (w) => request(w.candidateApp).post('/api/r1/meet/exchange').send({ ticket: MEET_TICKET }),
  },
];

interface Recorded {
  status: number;
  cache_control: string | null;
  body: unknown;
  /** The raw answer text, kept for the worker context (byte-identical, 3.4). */
  text: string | null;
  calls: CallRecord[];
}

async function record(c: Case): Promise<Recorded> {
  const w = world(c.arrange);
  const response = await c.run(w);
  return {
    status: response.status,
    cache_control: (response.headers['cache-control'] as string | undefined) ?? null,
    body: normalize(response.body),
    text: c.name.startsWith('worker context') ? response.text : null,
    calls: normalize(w.db.calls) as CallRecord[],
  };
}

function loadFixture(): Record<string, Recorded> {
  return (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: Record<string, Recorded> }).cases;
}

const isOn = (s: SwitchState) => s.interviews === 'on';

describe('role-play requests against the main snapshot', () => {
  if (WRITE) {
    it('writes the main snapshot (R1_S6_ROLEPLAY_SNAPSHOT=write)', async () => {
      setSwitches({ builder: 'unset', interviews: 'unset' });
      const cases: Record<string, Recorded> = {};
      for (const c of CASES) cases[c.name] = await record(c);
      mkdirSync(path.dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, `${JSON.stringify({
        about: 'Role-play R1 requests recorded before slice S6 (structured Lexy bots). Written by r1-structured-runtime-roleplay.test.ts; do not edit by hand.',
        cases,
      }, null, 2)}\n`, 'utf8');
    });
    return;
  }

  it('the snapshot holds every case, each one answered as main answers it', () => {
    const fixture = loadFixture();
    expect(Object.keys(fixture).sort()).toEqual(CASES.map((c) => c.name).sort());
    expect(fixture['send']!.status).toBe(201);
    expect(fixture['browser start']!.status).toBe(201);
    expect(fixture['worker context']!.status).toBe(200);
    expect(fixture['Meet exchange (admission)']!.status).toBe(202);
    // The fixture is not empty of calls: the comparison below means something.
    for (const c of CASES) expect(fixture[c.name]!.calls.length, c.name).toBeGreaterThan(0);
  });

  for (const state of SWITCH_STATES) {
    describe(switchLabel(state), () => {
      for (const c of CASES) {
        if (c.offOnly && isOn(state)) continue;
        it(`${c.name}: the same answer and the same database calls${isOn(state) && c.admits ? ', plus one read-only call before admission' : ''}`, async () => {
          const main = loadFixture()[c.name]!;
          setSwitches(state);
          const now = await record(c);

          expect(now.status).toBe(main.status);
          expect(now.cache_control).toBe(main.cache_control);
          expect(now.body).toEqual(main.body);
          if (main.text !== null) expect(now.text, 'the worker context is byte-identical').toBe(main.text);

          let calls = now.calls;
          if (isOn(state) && c.admits) {
            const extra = calls.flatMap((call, i) => (call.t === 'rpc' && call.fn === READ_ONLY_PIN_CALL ? [i] : []));
            expect(extra, 'exactly one read-only bot lookup').toHaveLength(1);
            const at = extra[0]!;
            expect((calls[at] as Extract<CallRecord, { t: 'rpc' }>).args).toEqual({ p_round_id: ROUND });
            const admitAt = calls.findIndex((call) => call.t === 'rpc' && call.fn === 'r1_admit_attempt');
            expect(admitAt, 'the lookup comes before admission').toBeGreaterThan(at);
            calls = calls.filter((_, i) => i !== at);
          }
          // No other new call: no pin, no tie, no write, no lock.
          expect(comparableCalls(calls)).toEqual(comparableCalls(main.calls));
          expect(selectsCovered(main.calls, calls)).toEqual([]);
        });
      }
    });
  }
});

describe('role-play start with the interviews switch on: the read-only lookup can only refuse before admission', () => {
  for (const failure of ['an error answer', 'a thrown call'] as const) {
    it(`${failure} from r1_structured_bot_for_round refuses with 503 before admission and spends no start`, async () => {
      setSwitches({ builder: 'on', interviews: 'on' });
      const w = world((t) => { grantConsent(t); });
      w.db.rpc[READ_ONLY_PIN_CALL] = failure === 'an error answer'
        ? () => ({ __error: { message: 'boom' } })
        : () => { throw new Error('connection reset'); };
      const response = await request(w.candidateApp).post('/api/r1/attempts').send({ token: LINK });
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'service_unavailable' });
      expect(w.db.rpcCalls('r1_admit_attempt')).toEqual([]);
      expect(round(w.tables).starts_used).toBe(0);
      expect(w.tables.call_sessions).toEqual([]);
      expect(w.db.writes()).toEqual([]);
    });
  }

  it('a role-play round never gets a pin, a tie or a structured column written, in any state', async () => {
    for (const state of SWITCH_STATES) {
      setSwitches(state);
      const w = world((t) => { grantConsent(t); });
      const response = await request(w.candidateApp).post('/api/r1/attempts').send({ token: LINK });
      expect(response.status, switchLabel(state)).toBe(201);
      expect(w.db.rpcCalls('r1_structured_pin_round'), switchLabel(state)).toEqual([]);
      expect(w.db.rpcCalls('r1_structured_tie_rounds'), switchLabel(state)).toEqual([]);
      expect(round(w.tables)).toMatchObject({ r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null });
    }
  });

  it('a role-play round with a start already spent makes no structured call at all, switch on', async () => {
    setSwitches({ builder: 'on', interviews: 'on' });
    const w = world((t) => { grantConsent(t); round(t).starts_used = 1; });
    w.db.rpc[READ_ONLY_PIN_CALL] = () => { throw new Error('must not be called'); };
    const response = await request(w.candidateApp).post('/api/r1/attempts').send({ token: LINK });
    expect(response.status).toBe(201);
    expect(w.db.calls.filter((c) => c.t === 'rpc' && c.fn.startsWith('r1_structured_'))).toEqual([]);
  });
});
