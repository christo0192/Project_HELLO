/**
 * Slice S6 (structured Lexy bots, API runtime): the dashboard send
 * `POST /api/candidates/:id/interview-rounds` with an optional `r1_bot_id` (design v3 2.6
 * `r1_send_round_with_bot`, 3.2 "used only when R1_STRUCTURED_INTERVIEWS=on; otherwise ignored and
 * today's call is made byte for byte", 3.6, 8.1; OpenAPI sendR1InterviewRound; 9.1 S6 "Send").
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ db: { current: null as any } }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => mocks.db.current.from(table),
    rpc: (fn: string, args: unknown) => mocks.db.current.rpc(fn, args),
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import { getAuditSink, setAuditSink } from '../lib/audit.js';
import { r1Router } from '../routes/r1.js';
import { CANDIDATE } from './support/r1-candidate-harness.js';
import {
  BOT, OTHER_BOT, OWNER, STRANGER, SWITCH_STATES, addBot, createRuntimeDb, runtimeTables, setSwitches, sha256, switchLabel,
  versionRow, type Row, type RuntimeDb, type Tables,
} from './support/r1-structured-runtime-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names the design does not fix; one place to align them)
//  A1. With a bot the route calls `r1_send_round_with_bot` with today's `r1_send_round` arguments
//      (same names, same values) plus `p_bot_id` (and optionally `p_now`), and never `r1_send_round`
//      itself (0233 §6).
//  A2. Its refusals `bot_not_found`, `bot_archived`, `bot_not_live` are answered 409 with that word
//      (OpenAPI); `r1_send_round`'s own refusals keep today's mapping (`paused` is `r1_paused`).
//  A3. An `r1_bot_id` that is not a UUID, with the interviews switch on, is refused with a 4xx and
//      creates nothing (the design names no code).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const ENV_KEYS = ['R1_ENABLED', 'R1_STRUCTURED_BUILDER', 'R1_STRUCTURED_INTERVIEWS'];
const savedEnv: Record<string, string | undefined> = {};
let originalSink: ReturnType<typeof getAuditSink>;
const SEND_ARGS = ['p_candidate_id', 'p_role_id', 'p_created_by', 'p_link_token_digest', 'p_candidate_status_at_send', 'p_expires_at'];

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  setSwitches({ builder: 'on', interviews: 'on' });
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
});
afterEach(() => {
  setAuditSink(originalSink);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function world(arrange: (t: Tables) => void = () => undefined): { db: RuntimeDb; tables: Tables; as: (role: 'admin' | 'interviewer' | 'viewer', id?: string) => express.Express } {
  const tables = runtimeTables();
  tables.interview_rounds = [];
  addBot(tables);
  arrange(tables);
  const db = createRuntimeDb(tables);
  mocks.db.current = db.client;
  const as = (role: 'admin' | 'interviewer' | 'viewer', id = OWNER) => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).authUser = { id, appRole: role, active: true };
      next();
    });
    app.use('/api', r1Router);
    return app;
  };
  return { db, tables, as };
}

const send = (app: express.Express, body: Row) => request(app).post(`/api/candidates/${CANDIDATE}/interview-rounds`).send(body);
const sendRpcs = (db: RuntimeDb) => db.calls.flatMap((c) => (c.t === 'rpc' && c.fn.startsWith('r1_send_round') ? [c.fn] : []));

/** What the request sends to the database, with the random digest and the clock-made expiry set aside. */
function sendArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(SEND_ARGS.map((key) => [key, key === 'p_link_token_digest' || key === 'p_expires_at' ? typeof args[key] : args[key]]));
}

describe('without r1_bot_id: today\'s send, in every switch state', () => {
  for (const state of SWITCH_STATES) {
    it(switchLabel(state), async () => {
      setSwitches(state);
      const w = world();
      const response = await send(w.as('interviewer'), { india_location_attested: true });
      expect(response.status).toBe(201);
      expect(sendRpcs(w.db)).toEqual(['r1_send_round']);
      expect(Object.keys(w.db.rpcCalls('r1_send_round')[0]!).sort()).toEqual([...SEND_ARGS].sort());
      expect(w.tables.interview_rounds![0]).toMatchObject({ r1_bot_id: null, r1_bot_tie_source: null });
      expect(response.body).not.toHaveProperty('bot');
    });
  }
});

describe('with r1_bot_id while the interviews switch is off: ignored, today\'s call byte for byte', () => {
  for (const state of SWITCH_STATES.filter((s) => s.interviews !== 'on')) {
    it(switchLabel(state), async () => {
      setSwitches(state);
      const plain = world();
      await send(plain.as('interviewer'), { india_location_attested: true });
      const withBot = world();
      const response = await send(withBot.as('interviewer'), { india_location_attested: true, r1_bot_id: BOT });
      expect(response.status).toBe(201);
      expect(sendRpcs(withBot.db)).toEqual(['r1_send_round']);
      expect(sendArgs(withBot.db.rpcCalls('r1_send_round')[0]!)).toEqual(sendArgs(plain.db.rpcCalls('r1_send_round')[0]!));
      expect(Object.keys(withBot.db.rpcCalls('r1_send_round')[0]!).sort()).toEqual([...SEND_ARGS].sort());
      expect(withBot.tables.interview_rounds![0]).toMatchObject({ r1_bot_id: null, r1_bot_tie_source: null });
    });
  }
});

describe('with r1_bot_id while the interviews switch is on', () => {
  it('a live bot: r1_send_round_with_bot with today\'s arguments plus the bot; the round is tied (send)', async () => {
    const plain = world();
    await send(plain.as('interviewer'), { india_location_attested: true });
    const w = world();
    const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status, response.text).toBe(201);
    expect(sendRpcs(w.db)).toEqual(['r1_send_round_with_bot']);
    const args = w.db.rpcCalls('r1_send_round_with_bot')[0]!;
    expect(args.p_bot_id).toBe(BOT);
    expect(sendArgs(args)).toEqual(sendArgs(plain.db.rpcCalls('r1_send_round')[0]!));
    expect(Object.keys(args).filter((key) => !SEND_ARGS.includes(key) && key !== 'p_bot_id' && key !== 'p_now')).toEqual([]);
    // The join link's token is the one whose digest was stored.
    const token = String(response.body.join_url).split('#')[1]!;
    expect(args.p_link_token_digest).toBe(sha256(token));
    expect(w.tables.interview_rounds).toHaveLength(1);
    expect(w.tables.interview_rounds![0]).toMatchObject({ r1_bot_id: BOT, r1_bot_tie_source: 'send', r1_bot_version_id: null });
  });

  for (const [label, arrange, code] of [
    ['a draft bot', (t: Tables) => { t.r1_bots![0]!.status = 'draft'; }, 'bot_not_live'],
    ['an archived bot', (t: Tables) => { Object.assign(t.r1_bots![0]!, { status: 'archived', archived_at: new Date().toISOString() }); }, 'bot_archived'],
    ['an unknown bot', (t: Tables) => { t.r1_bots = []; }, 'bot_not_found'],
  ] as const) {
    it(`${label}: 409 ${code}, no round created`, async () => {
      const w = world(arrange);
      const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: BOT });
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: code });
      expect(w.tables.interview_rounds).toEqual([]);
      expect(w.db.rpcCalls('r1_send_round')).toEqual([]);
    });
  }

  it('a bot with no published version that is not live: refused, never sent as the mock call', async () => {
    const w = world((t) => {
      addBot(t, { id: OTHER_BOT, name: 'Unpublished', status: 'draft', versions: [] });
    });
    const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: OTHER_BOT });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'bot_not_live' });
    expect(w.tables.interview_rounds).toEqual([]);
  });

  it('R1 paused: today\'s refusal word, with a bot too', async () => {
    const w = world((t) => { t.r1_settings![0]!.paused = true; });
    const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'r1_paused' });
    expect(w.tables.interview_rounds).toEqual([]);
  });

  it('an r1_bot_id that is not a UUID creates nothing', async () => {
    const w = world();
    const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: 'not-a-uuid' });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(w.tables.interview_rounds).toEqual([]);
    expect(sendRpcs(w.db)).toEqual([]);
  });

  it('a second published version does not matter at send: the round is tied, the version is fixed only at the pin', async () => {
    const w = world((t) => {
      t.r1_bot_versions!.push(versionRow('b2000000-0000-4000-8000-0000000000f9', BOT, 2));
      t.r1_bots![0]!.latest_version_id = 'b2000000-0000-4000-8000-0000000000f9';
    });
    const response = await send(w.as('admin', STRANGER), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(201);
    expect(w.tables.interview_rounds![0]).toMatchObject({ r1_bot_id: BOT, r1_bot_version_id: null, r1_bot_resolved_at: null });
  });
});

describe('the candidate must be one the user may act on (today\'s rule, before any bot is looked at)', () => {
  it('an interviewer who does not own the candidate sends with a bot as an admin does, and the candidate keeps its owner (M056)', async () => {
    const w = world();
    const response = await send(w.as('interviewer', STRANGER), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(201);
    expect(sendRpcs(w.db)).toEqual(['r1_send_round_with_bot']);
    expect(w.tables.interview_rounds).toHaveLength(1);
    expect(w.tables.interview_rounds![0]).toMatchObject({ r1_bot_id: BOT, r1_bot_tie_source: 'send', created_by: STRANGER });
    expect(w.tables.candidates![0]!.owner_id).toBe(OWNER);
  });

  it('a viewer: 403, nothing sent', async () => {
    const w = world();
    const response = await send(w.as('viewer', OWNER), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(403);
    expect(sendRpcs(w.db)).toEqual([]);
  });

  it('an admin may send with a bot for any candidate', async () => {
    const w = world();
    const response = await send(w.as('admin', STRANGER), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(201);
    expect(sendRpcs(w.db)).toEqual(['r1_send_round_with_bot']);
  });

  it('a blocked decision use is refused before any bot is looked at', async () => {
    const w = world((t) => { t.candidates![0]!.decision_use_blocked_at = new Date().toISOString(); });
    const response = await send(w.as('interviewer'), { india_location_attested: true, r1_bot_id: BOT });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'decision_use_blocked' });
    expect(sendRpcs(w.db)).toEqual([]);
  });

  it('the attestation is still required with a bot', async () => {
    const w = world();
    const response = await send(w.as('interviewer'), { r1_bot_id: BOT });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'india_location_attestation_required' });
    expect(sendRpcs(w.db)).toEqual([]);
  });
});
