/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.2 and R1.9; design notime v1 A18; attack M1;
 * R5 (f)): the worker ledger route POST /api/internal/r1/structured/ledger accepts the ledgers of a
 * worker that has no maximum per bot and a 60-minute safety stop.
 *
 *   - `interview_seconds` and a topic's `seconds` up to 4800 (above the structured residency, 4680 s);
 *     4801 is refused;
 *   - `pacing.effective_minutes` optional: a new worker may omit it; a ledger that carries it (the new
 *     worker keeps sending 30, R1.9) and an old worker's ledger (10..30, with downgrades) still parse;
 *   - a 20-minute ledger from the new worker parses under the OLD bounds as well (attack M1: an API
 *     rolled back for any reason must keep short interviews' ledgers). On main that test passes: it
 *     guards the rollback path, it does not wait for a new rule.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ASSUMED NAMES AND SHAPES: none beyond the existing ledger route (201 stored, 400 refused, see
 * r1-bots-ledger.test.ts L1..L3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/supabase.js', async () => {
  const { botsDb } = await import('./support/r1-bots-fake-db.js');
  return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { createApp } from '../app.js';
import { mockAuthGetUser } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import { ADMIN, BOT_A, INT1, JWT, TOPIC_CORE_1, WORKER_SECRET, seedBot, validLedger, versionIdOf } from './support/r1-bots-fixtures.js';

const ROUTE = '/api/internal/r1/structured/ledger';
const SESSION = 'e1000000-0000-4000-8000-0000000000a1';
const ROOM = `screening-${SESSION}`;
const ROUND = 'f0000000-0000-4000-8000-0000000000a1';
const VERSION_A = versionIdOf(BOT_A);
const WORKER = { Authorization: `Bearer ${WORKER_SECRET}` };
const TOPIC_CORE_X = 't_corex00002';
const TOPIC_CORE_Y = 't_corey00003';

function app() {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(ADMIN, JWT) }, auditSinkOverride: async () => {},
  });
}
let seq = 0;
const post = (ledger: Row) => {
  seq += 1;
  return request(app()).post(ROUTE).set(WORKER).send({ room: ROOM, seq, final: true, ledger });
};
const stored = () => botsDb.rows('r1_structured_runs');

/** One ledger topic row with the fixture defaults, overridden. */
function topicRow(over: Row = {}): Row {
  return { ...(validLedger(VERSION_A).topics[0] as Row), ...over };
}

/**
 * A ledger of an interview that reached the 60-minute safety stop: the open topic cut (`partial` +
 * `time_cut`), the unasked topic `skipped_time`, pacing as the new worker writes it (R1.9).
 */
function seventyMinuteLedger(over: Row = {}): Row {
  return validLedger(VERSION_A, {
    interview_seconds: 4200,
    end_reason: 'time',
    topics: [
      topicRow({ topic_id: TOPIC_CORE_1, status: 'covered', depth_planned: 'deep_dive', depth_used: 'deep_dive', follow_ups: 4, seconds: 3000, first_turn: 4, last_turn: 60 }),
      topicRow({ topic_id: TOPIC_CORE_X, status: 'partial', depth_planned: 'deep_dive', depth_used: 'deep_dive', follow_ups: 2, seconds: 900, first_turn: 61, last_turn: 80, flags: ['time_cut'] }),
      topicRow({ topic_id: TOPIC_CORE_Y, status: 'skipped_time', depth_planned: 'probing', depth_used: 'probing', follow_ups: 0, seconds: 0, first_turn: null, last_turn: null }),
    ],
    pacing: { downgrades: 0, skipped_for_time: 1, effective_minutes: 30 },
    ...over,
  });
}

beforeEach(() => {
  seq = 0;
  const tables: Record<string, Row[]> = {
    interview_rounds: [
      { id: ROUND, candidate_id: 'd0000000-0000-4000-8000-0000000000a1', status: 'in_progress', starts_used: 1, expires_at: '2099-01-01T00:00:00.000Z', r1_bot_id: BOT_A, r1_bot_version_id: VERSION_A, r1_bot_resolved_at: '2026-12-25T10:00:00.000Z', r1_bot_tie_source: 'job' },
    ],
    call_sessions: [
      { id: SESSION, external_call_id: ROOM, mode: 'browser', interview_round_id: ROUND, status: 'in_progress', candidate_id: 'd0000000-0000-4000-8000-0000000000a1', ended_at: null, updated_at: '2026-12-25T10:00:00.000Z' },
    ],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'live' });
  botsDb.reset(tables);
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('WORKER_CONTEXT_SECRET', WORKER_SECRET);
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
  vi.stubEnv('RATE_LIMIT_IP', '100000');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('ledgers that hold today and must keep holding (rollback safety, attack M1)', () => {
  it('a 20-minute ledger from the new worker (effective_minutes 30 kept, R1.9) is stored: it fits the old bounds', async () => {
    const ledger = validLedger(VERSION_A, {
      interview_seconds: 1200,
      end_reason: 'completed',
      topics: [topicRow({ seconds: 1100, depth_planned: 'deep_dive', depth_used: 'deep_dive', follow_ups: 4 })],
      pacing: { downgrades: 0, skipped_for_time: 0, effective_minutes: 30 },
    });
    const res = await post(ledger);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored()[0]!.ledger).toEqual(ledger);
  });

  it('an old worker\'s ledger (effective_minutes 25, downgrades 3) is still stored', async () => {
    const ledger = validLedger(VERSION_A, {
      interview_seconds: 1500,
      topics: [topicRow({ depth_planned: 'deep_dive', depth_used: 'probing' })],
      pacing: { downgrades: 3, skipped_for_time: 2, effective_minutes: 25 },
    });
    const res = await post(ledger);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored()[0]!.ledger.pacing).toEqual({ downgrades: 3, skipped_for_time: 2, effective_minutes: 25 });
  });

  it('interview_seconds 4801 is refused (400) and nothing is stored', async () => {
    const res = await post(validLedger(VERSION_A, { interview_seconds: 4801 }));
    expect(res.status).toBe(400);
    expect(stored()).toEqual([]);
  });

  it('a topic of 4801 seconds is refused (400) and nothing is stored', async () => {
    const res = await post(validLedger(VERSION_A, { topics: [topicRow({ seconds: 4801 })] }));
    expect(res.status).toBe(400);
    expect(stored()).toEqual([]);
  });

  it('pacing stays a closed object: an unknown pacing key is still refused (400)', async () => {
    const res = await post(validLedger(VERSION_A, { pacing: { downgrades: 0, skipped_for_time: 0, effective_minutes: 30, budget_seconds: 90 } }));
    expect(res.status).toBe(400);
    expect(stored()).toEqual([]);
  });
});

describe('the widened ledger (R2.2, design A18)', () => {
  it('NEW: a ledger without pacing.effective_minutes is stored exactly as sent', async () => {
    const ledger = validLedger(VERSION_A, { pacing: { downgrades: 0, skipped_for_time: 0 } });
    const res = await post(ledger);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored()[0]!.ledger).toEqual(ledger);
    expect(stored()[0]!.ledger.pacing).not.toHaveProperty('effective_minutes');
  });

  it('NEW: a 70-minute ledger (interview_seconds 4200, one topic of 3000 s, end_reason time) is stored', async () => {
    const ledger = seventyMinuteLedger();
    const res = await post(ledger);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored()[0]!.ledger).toEqual(ledger);
  });

  it('NEW: the same 70-minute ledger without effective_minutes is stored', async () => {
    const ledger = seventyMinuteLedger({ pacing: { downgrades: 0, skipped_for_time: 1 } });
    const res = await post(ledger);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('NEW: interview_seconds 4800 (the bound) is stored', async () => {
    const res = await post(validLedger(VERSION_A, { interview_seconds: 4800 }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored()[0]!.ledger.interview_seconds).toBe(4800);
  });

  it('NEW: a topic of 4800 seconds (the bound) is stored', async () => {
    const res = await post(validLedger(VERSION_A, { interview_seconds: 4800, topics: [topicRow({ seconds: 4800 })] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('NEW: interview_seconds 2201 (above today\'s 2200) is no longer refused', async () => {
    const res = await post(validLedger(VERSION_A, { interview_seconds: 2201 }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
});
