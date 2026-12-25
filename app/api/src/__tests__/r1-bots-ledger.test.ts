/**
 * Structured Lexy bots, slice S4: the worker's ledger route POST /api/internal/r1/structured/ledger
 * (design v3 sections 2.6, 3.2, 3.3 LedgerV1, m22; S1 ruling R4; acceptance 9.1 S4 "Ledger route:
 * auth, stale seq, wrong version, size").
 *
 *   - worker bearer exactly as the existing internal R1 routes (workerAuth, routes/r1.ts):
 *     503 without a configured secret, 401 without a token, 403 with a wrong one;
 *   - the room finds the session as r1Session does; the body is {room, seq, final, ledger};
 *   - LedgerV1 is checked before the database (400, nothing called);
 *   - r1_structured_record_run answers ok (201), ignored (200, a stale seq), session_mismatch or
 *     session_closed (409 r1_session: the wrong version or a closed session);
 *   - 64 kB route limit; a ledger over 49152 bytes is refused;
 *   - it works whatever the switches say: a tied round finishes on its bot after "off" (8.1).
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
import { ADMIN, AUTH, BOT_A, BOT_B, INT1, INT2, JWT, WORKER_SECRET, seedBot, validLedger, versionIdOf } from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES (the design does not fix these; align with the builder here, once)
//
//  L1. 201 on a stored ledger (new or newer seq); 200 with `ignored` somewhere in the body for a
//      stale seq; 409 {error:'r1_session'} for a room that is not a live R1 browser session and for
//      session_mismatch / session_closed; 400 for a bad body (code read leniently).
//  L2. The room is `screening-<session uuid>` and is looked up as r1Session does (call_sessions by
//      external_call_id). A room that is not a live R1 browser session answers 409 r1_session.
//  L3. A body over the 64 kB route limit answers 413 (express.json) or 400; the database is not asked.
// ═════════════════════════════════════════════════════════════════════════════════════════════

const ROUTE = '/api/internal/r1/structured/ledger';
const SESSION = 'e1000000-0000-4000-8000-000000000001';
const ROOM = `screening-${SESSION}`;
const SESSION_DONE = 'e1000000-0000-4000-8000-000000000002';
const SESSION_RP = 'e1000000-0000-4000-8000-000000000003';
const ROUND = 'f0000000-0000-4000-8000-000000000001';
const ROUND_RP = 'f0000000-0000-4000-8000-000000000003';
const VERSION_A = versionIdOf(BOT_A);
const WORKER = { Authorization: `Bearer ${WORKER_SECRET}` };

function app() {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(ADMIN, JWT) }, auditSinkOverride: async () => {},
  });
}
const post = (body: unknown, headers: Record<string, string> = WORKER) => request(app()).post(ROUTE).set(headers).send(body as object);
const recordCalls = () => botsDb.rpcCalls.filter((c) => c.fn === 'r1_structured_record_run');
const stored = () => botsDb.rows('r1_structured_runs');

beforeEach(() => {
  const tables: Record<string, Row[]> = {
    interview_rounds: [
      { id: ROUND, candidate_id: 'd0000000-0000-4000-8000-000000000001', status: 'in_progress', starts_used: 1, expires_at: '2099-01-01T00:00:00.000Z', r1_bot_id: BOT_A, r1_bot_version_id: VERSION_A, r1_bot_resolved_at: '2026-12-22T10:00:00.000Z', r1_bot_tie_source: 'job' },
      { id: ROUND_RP, candidate_id: 'd0000000-0000-4000-8000-000000000002', status: 'in_progress', starts_used: 1, expires_at: '2099-01-01T00:00:00.000Z', r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null },
    ],
    call_sessions: [
      { id: SESSION, external_call_id: ROOM, mode: 'browser', interview_round_id: ROUND, status: 'in_progress', candidate_id: 'd0000000-0000-4000-8000-000000000001', ended_at: null, updated_at: '2026-12-22T10:00:00.000Z' },
      { id: SESSION_DONE, external_call_id: `screening-${SESSION_DONE}`, mode: 'browser', interview_round_id: ROUND, status: 'completed', candidate_id: 'd0000000-0000-4000-8000-000000000001', ended_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
      { id: SESSION_RP, external_call_id: `screening-${SESSION_RP}`, mode: 'browser', interview_round_id: ROUND_RP, status: 'in_progress', candidate_id: 'd0000000-0000-4000-8000-000000000002', ended_at: null, updated_at: '2026-12-22T10:00:00.000Z' },
    ],
  };
  seedBot(tables, { id: BOT_A, owner: INT1.id, name: 'Applied AI screen', status: 'live' });
  seedBot(tables, { id: BOT_B, owner: INT2.id, name: 'Data screen', status: 'live' });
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

describe('worker auth, as the existing internal R1 routes', () => {
  const body = () => ({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A) });

  it('401 without a token', async () => {
    const res = await post(body(), {});
    expect(res.status).toBe(401);
    expect(recordCalls()).toEqual([]);
  });

  it('403 with a wrong token; a staff session token is not a worker token', async () => {
    expect((await post(body(), { Authorization: `Bearer ${'x'.repeat(WORKER_SECRET.length)}` })).status).toBe(403);
    expect([401, 403]).toContain((await post(body(), AUTH)).status);
    expect(recordCalls()).toEqual([]);
  });

  it('503 worker_auth_not_configured when the secret is unset or short', async () => {
    vi.stubEnv('WORKER_CONTEXT_SECRET', 'short');
    const res = await post(body());
    expect(res.status).toBe(503);
    expect(recordCalls()).toEqual([]);
  });
});

describe('storing the ledger (r1_structured_record_run)', () => {
  it('201 on the first checkpoint, with exactly the session, seq, final flag and ledger', async () => {
    const ledger = validLedger(VERSION_A);
    const res = await post({ room: ROOM, seq: 1, final: false, ledger });
    expect(res.status).toBe(201);
    const [call] = recordCalls();
    expect(call!.args).toEqual({ p_session_id: SESSION, p_seq: 1, p_final: false, p_ledger: ledger });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ session_id: SESSION, seq: 1, final: false, bot_version_id: VERSION_A });
  });

  it('a newer seq replaces it; the same or an older seq is 200 ignored and changes nothing', async () => {
    expect((await post({ room: ROOM, seq: 2, final: false, ledger: validLedger(VERSION_A) })).status).toBe(201);
    const newer = await post({ room: ROOM, seq: 3, final: true, ledger: validLedger(VERSION_A, { interview_seconds: 900 }) });
    expect([200, 201]).toContain(newer.status);
    expect(JSON.stringify(newer.body)).not.toContain('ignored');
    expect(stored()[0]).toMatchObject({ seq: 3, final: true });
    for (const seq of [3, 1]) {
      const stale = await post({ room: ROOM, seq, final: false, ledger: validLedger(VERSION_A, { interview_seconds: 10 }) });
      expect(stale.status).toBe(200);
      expect(JSON.stringify(stale.body)).toContain('ignored');
    }
    expect(stored()[0]).toMatchObject({ seq: 3, final: true });
    expect(stored()[0]!.ledger.interview_seconds).toBe(900);
  });

  it('a ledger naming another version is refused (409 r1_session) and nothing is stored', async () => {
    const res = await post({ room: ROOM, seq: 1, final: true, ledger: validLedger(versionIdOf(BOT_B)) });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('r1_session');
    expect(stored()).toEqual([]);
  });

  it('a role-play session (round not pinned) is refused (409) and nothing is stored', async () => {
    const res = await post({ room: `screening-${SESSION_RP}`, seq: 1, final: false, ledger: validLedger(VERSION_A) });
    expect(res.status).toBe(409);
    expect(stored()).toEqual([]);
  });

  it('a session that ended long ago is refused (409)', async () => {
    const res = await post({ room: `screening-${SESSION_DONE}`, seq: 1, final: true, ledger: validLedger(VERSION_A) });
    expect(res.status).toBe(409);
    expect(stored()).toEqual([]);
  });

  it('an unknown room is 409 r1_session without calling the database function', async () => {
    const res = await post({ room: 'screening-e1000000-0000-4000-8000-0000000000ff', seq: 1, final: false, ledger: validLedger(VERSION_A) });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('r1_session');
    expect(recordCalls()).toEqual([]);
  });

  it('works with both switches off: a tied round finishes on its bot (design 8.1)', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const res = await post({ room: ROOM, seq: 1, final: true, ledger: validLedger(VERSION_A) });
    expect(res.status).toBe(201);
    expect(stored()).toHaveLength(1);
  });

  it('a database failure is 503, never a 2xx', async () => {
    botsDb.failRpc.add('r1_structured_record_run');
    const res = await post({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A) });
    expect(res.status).toBe(503);
  });
});

describe('the body is checked before the database (LedgerV1, design 3.3)', () => {
  it.each([
    ['a malformed room', { room: 'room-1', seq: 1, final: false, ledger: validLedger(VERSION_A) }],
    ['seq 0', { room: ROOM, seq: 0, final: false, ledger: validLedger(VERSION_A) }],
    ['a fractional seq', { room: ROOM, seq: 1.5, final: false, ledger: validLedger(VERSION_A) }],
    ['final not a boolean', { room: ROOM, seq: 1, final: 'yes', ledger: validLedger(VERSION_A) }],
    ['no ledger', { room: ROOM, seq: 1, final: false }],
    ['a ledger with an unknown key', { room: ROOM, seq: 1, final: false, ledger: { ...validLedger(VERSION_A), extra: 1 } }],
    ['a ledger of another schema', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { schema: 2 }) }],
    ['a ledger version that is not a uuid', { room: ROOM, seq: 1, final: false, ledger: validLedger('version-1') }],
    ['a bad topic status', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { topics: [{ ...validLedger(VERSION_A).topics[0], status: 'great' }] }) }],
    ['31 topics', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { topics: Array.from({ length: 31 }, (_, i) => ({ ...validLedger(VERSION_A).topics[0], topic_id: `t_x${String(i).padStart(9, '0')}` })) }) }],
    // No time pressure (rulings R2.2): the bounds are 4800 s and an optional effective_minutes up to 60.
    ['interview seconds over 4800', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { interview_seconds: 4801 }) }],
    ['topic seconds over 4800', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { topics: [{ ...validLedger(VERSION_A).topics[0], seconds: 4801 }] }) }],
    ['effective minutes over 60', { room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { pacing: { downgrades: 0, skipped_for_time: 0, effective_minutes: 61 } }) }],
    ['a ledger over 49152 bytes', { room: ROOM, seq: 1, final: false, ledger: { ...validLedger(VERSION_A), gate: { status: 'not_run', failed_topic_id: null, confirmed: false, heard: 'h'.repeat(50_000) } } }],
  ])('400 for %s, and nothing is called or stored', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(recordCalls()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('a body over the 64 kB route limit is refused (413 or 400) before anything is read', async () => {
    const res = await post({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A), padding: 'p'.repeat(70_000) });
    expect([400, 413]).toContain(res.status);
    expect(recordCalls()).toEqual([]);
  });

  it.each([
    ['a 70-minute interview (4200 s, a 2100 s topic, effective_minutes 30)', { interview_seconds: 4200, topics: [{ ...validLedger(VERSION_A).topics[0], seconds: 2100 }] }],
    ['the bounds themselves (4800 s)', { interview_seconds: 4800, topics: [{ ...validLedger(VERSION_A).topics[0], seconds: 4800 }] }],
    ['no effective_minutes', { pacing: { downgrades: 0, skipped_for_time: 2 } }],
    ['an older worker\'s pacing (effective_minutes 30, 3 downgrades)', { pacing: { downgrades: 3, skipped_for_time: 1, effective_minutes: 30 } }],
  ])('%s is stored (no time pressure, rulings R2.2)', async (_label, over) => {
    const res = await post({ room: ROOM, seq: 1, final: true, ledger: validLedger(VERSION_A, over) });
    expect(res.status).toBe(201);
  });

  it('a full 30-topic ledger (the largest valid one) is stored', async () => {
    const topics = Array.from({ length: 30 }, (_, i) => ({ ...validLedger(VERSION_A).topics[0], topic_id: `t_x${String(i).padStart(9, '0')}`, flags: ['judge_fallback', 'not_understood', 'injection_attempt', 'time_cut', 'candidate_question', 'held_turns', 'reply_lost'] }));
    const ledger = validLedger(VERSION_A, { topics, gate: { status: 'failed', failed_topic_id: 't_x000000000', confirmed: true, heard: 'h'.repeat(120) } });
    expect(Buffer.byteLength(JSON.stringify(ledger))).toBeLessThan(49152);
    const res = await post({ room: ROOM, seq: 1, final: true, ledger });
    expect(res.status).toBe(201);
  });
});

// The Lexy turns the model worded (the scoring slice audits only those). Optional: older workers do
// not send it. Stored exactly as sent.
describe('lexy_model_turns (optional list of turn indexes)', () => {
  it('with it: 201 and the stored ledger keeps it exactly as sent', async () => {
    const turns = [0, 3, 3, 7, 12, 399];
    const ledger = validLedger(VERSION_A, { lexy_model_turns: turns });
    const res = await post({ room: ROOM, seq: 1, final: true, ledger });
    expect(res.status).toBe(201);
    expect(stored()[0]!.ledger.lexy_model_turns).toEqual(turns);
    expect(stored()[0]!.ledger).toEqual(ledger);
  });

  it('an empty list and 400 entries are both stored', async () => {
    expect((await post({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { lexy_model_turns: [] }) })).status).toBe(201);
    const many = Array.from({ length: 400 }, (_, i) => i);
    expect((await post({ room: ROOM, seq: 2, final: false, ledger: validLedger(VERSION_A, { lexy_model_turns: many }) })).status).toBe(201);
    expect(stored()[0]!.ledger.lexy_model_turns).toEqual(many);
  });

  it('without it: still 201, and nothing is added', async () => {
    const ledger = validLedger(VERSION_A);
    const res = await post({ room: ROOM, seq: 1, final: false, ledger });
    expect(res.status).toBe(201);
    expect(stored()[0]!.ledger).not.toHaveProperty('lexy_model_turns');
  });

  it.each([
    ['more than 400 entries', Array.from({ length: 401 }, (_, i) => i)],
    ['a negative index', [1, -1]],
    ['a non-integer', [1, 2.5]],
    ['a string index', [1, '2']],
    ['not an array (a number)', 3],
    ['not an array (an object)', { 0: 1 }],
    ['null', null],
  ])('%s: 400 invalid_ledger, nothing called or stored', async (_label, turns) => {
    const res = await post({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { lexy_model_turns: turns }) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_ledger');
    expect(recordCalls()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('every other unknown key is still refused (400 invalid_ledger)', async () => {
    for (const extra of [{ lexy_turns: [1] }, { model_turns: [1] }, { transcript: 'hello' }]) {
      const res = await post({ room: ROOM, seq: 1, final: false, ledger: validLedger(VERSION_A, { lexy_model_turns: [1], ...extra }) });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_ledger');
    }
    expect(recordCalls()).toEqual([]);
  });
});
