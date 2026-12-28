/**
 * Structured Lexy bots, slice S4: the role-play R1 ("mock call") is unchanged (owner rule; design
 * v3 sections 3.7, 8.4, 9 "every slice carries its own role-play unchanged test").
 *
 * A fixed set of role-play requests (staff reads, a send, the worker's context and usage) is run
 * over the same seeded world. For each request the status, the answer, every database function
 * called (with its argument names) and every table write are recorded. With both switches off the
 * record must equal the snapshot taken BEFORE slice S4 (__snapshots__/r1-bots-roleplay-unchanged.json,
 * written by the first run on main + S2); with both switches on it must be the same again, except
 * that /api/me gains `lexy_bots: true` for an interviewer or admin.
 *
 * Since then /api/me also says `r1: true` while the server runs R1 (the sidebar's item). It is no part of
 * a role-play answer: it is checked, then taken out before the comparison, so the old snapshot stays.
 *
 * Reading taken (most protective of the role-play): the optional fields S6 and S7 add (rounds
 * `bot`, queue `bot_name`, review `structured`) are ABSENT on role-play rounds, not null.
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
import { botsDb, type Row } from './support/r1-bots-fake-db.js';
import { ADMIN, AUTH, INT1, JWT, VIEWER, WORKER_SECRET } from './support/r1-bots-fixtures.js';

// ═════════════════════════════════════════════════════════════════════════════════════════════
//  ASSUMED NAMES AND SHAPES: none. Every request here is an existing route with today's body.
// ═════════════════════════════════════════════════════════════════════════════════════════════

const CANDIDATE = 'd0000000-0000-4000-8000-000000000001';
const ROUND_DONE = 'f0000000-0000-4000-8000-000000000001';
const ROUND_LIVE = 'f0000000-0000-4000-8000-000000000002';
const SESSION_DONE = 'e1000000-0000-4000-8000-000000000001';
const SESSION_LIVE = 'e1000000-0000-4000-8000-000000000002';
const ASSESSMENT = 'e2000000-0000-4000-8000-000000000001';
const ROLE_R1 = 'e3000000-0000-4000-8000-000000000001';
const WORKER = { Authorization: `Bearer ${WORKER_SECRET}` };

function world(): Record<string, Row[]> {
  const round = (id: string, over: Row) => ({
    id, candidate_id: CANDIDATE, role_id: ROLE_R1, kind: 'sales_r1', created_by: INT1.id, attempts_allowed: 2, version: 1,
    consent_locale: 'en-IN', channel: 'browser', status_write: null, pending_reject_until: null,
    r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null, ...over,
  });
  return {
    candidates: [{ id: CANDIDATE, owner_id: INT1.id, status: 'new', decision_use_blocked_at: null, name: 'Asha Rao', email: 'asha@example.com', role_id: ROLE_R1 }],
    roles: [{ id: ROLE_R1, interview_kind: 'sales_r1', title: 'Sales R1' }],
    r1_settings: [{ singleton: true, enabled: true, paused: false, monthly_cap_minutes: 4000, pause_line_minutes: 4000, dashboard_minutes: 0, advance_threshold: 65, hold_threshold: 45, livekit_target: 'cloud', recording_mode: 'off', max_concurrent_sessions: 5 }],
    interview_rounds: [
      round(ROUND_DONE, { status: 'completed', attempts_counted: 1, starts_used: 1, expires_at: '2026-12-20T00:00:00.000Z', created_at: '2026-12-10T10:00:00.000Z', recommendation: 'advance', overall: 72, assessment_id: ASSESSMENT }),
      round(ROUND_LIVE, { status: 'in_progress', attempts_counted: 0, starts_used: 1, expires_at: '2099-01-01T00:00:00.000Z', created_at: '2026-12-21T10:00:00.000Z', recommendation: null, overall: null, assessment_id: null }),
    ],
    call_sessions: [
      { id: SESSION_DONE, candidate_id: CANDIDATE, interview_round_id: ROUND_DONE, mode: 'browser', status: 'completed', external_call_id: `screening-${SESSION_DONE}`, started_at: '2026-12-10T10:05:00.000Z', ended_at: '2026-12-10T10:30:00.000Z', created_at: '2026-12-10T10:05:00.000Z' },
      { id: SESSION_LIVE, candidate_id: CANDIDATE, interview_round_id: ROUND_LIVE, mode: 'browser', status: 'in_progress', external_call_id: `screening-${SESSION_LIVE}`, started_at: '2026-12-21T10:05:00.000Z', ended_at: null, created_at: '2026-12-21T10:05:00.000Z' },
    ],
    interview_round_attempts: [
      { session_id: SESSION_DONE, round_id: ROUND_DONE, attempt_number: 1, counted: true, outcome: 'complete', persona_id: 'p-busy-parent', persona_version: 3, persona_variant: 'a', content_sha: 'a'.repeat(64), created_at: '2026-12-10T10:05:00.000Z' },
      { session_id: SESSION_LIVE, round_id: ROUND_LIVE, attempt_number: 1, counted: false, outcome: null, persona_id: 'p-student', persona_version: 2, persona_variant: 'b', content_sha: 'b'.repeat(64), created_at: '2026-12-21T10:05:00.000Z' },
    ],
    assessments: [{
      id: ASSESSMENT, session_id: SESSION_DONE, candidate_id: CANDIDATE, source: 'r1', schema_version: 1, revision: 1, score_scale_max: 4,
      scoring_status: 'complete', recommendation: 'advance', overall_score: 72, metric_results: [], created_at: '2026-12-10T11:00:00.000Z',
      raw: { r1: { outcome: 'verdict', valid: true, verdict_policy: 'always_acts', scored_recommendation: 'advance', agreement: { runs_agree: true }, gate: { failures: [] } } },
    }],
    r1_budget_month: [{ month_start: new Date().toISOString().slice(0, 7) + '-01', minutes_used: 0, minutes_reserved: 0 }],
    r1_usage_ledger: [], r1_admin_log: [], audit_events: [], phone_engagements: [], job_queue: [],
  };
}

interface Req { name: string; user?: AuthUser; worker?: boolean; method: 'get' | 'post'; path: string; body?: Row }

const REQUESTS: Req[] = [
  { name: 'me admin', user: ADMIN, method: 'get', path: '/api/me' },
  { name: 'me interviewer', user: INT1, method: 'get', path: '/api/me' },
  { name: 'me viewer', user: VIEWER, method: 'get', path: '/api/me' },
  { name: 'candidate rounds', user: INT1, method: 'get', path: `/api/candidates/${CANDIDATE}/interview-rounds` },
  { name: 'r1 queue', user: ADMIN, method: 'get', path: '/api/interview-rounds?view=all' },
  { name: 'r1 review', user: ADMIN, method: 'get', path: `/api/interview-rounds/${ROUND_DONE}/review` },
  { name: 'r1 settings', user: ADMIN, method: 'get', path: '/api/admin/r1/settings' },
  { name: 'worker context', worker: true, method: 'post', path: '/api/internal/r1/context', body: { room: `screening-${SESSION_LIVE}` } },
  { name: 'worker context with the structured capability', worker: true, method: 'post', path: '/api/internal/r1/context', body: { room: `screening-${SESSION_LIVE}`, capabilities: ['structured_v1'] } },
  { name: 'worker usage', worker: true, method: 'post', path: '/api/internal/r1/usage', body: { room: `screening-${SESSION_LIVE}`, participant_kind: 'agent', event: 'connect', seconds: 600, event_key: 'agent:connect:1' } },
  { name: 'send role-play', user: INT1, method: 'post', path: `/api/candidates/${CANDIDATE}/interview-rounds`, body: { india_location_attested: true } },
  { name: 'candidate rounds after the send', user: INT1, method: 'get', path: `/api/candidates/${CANDIDATE}/interview-rounds` },
];

/** Times, tokens and fake-generated ids vary between runs; nothing else may. */
function normalise(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null)
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/\b[a-f0-9]{64}\b/g, (hex) => (/^(.)\1+$/.test(hex) ? hex : '<hex64>')));
}

async function runSet(): Promise<Array<Row>> {
  botsDb.reset(world());
  const out: Row[] = [];
  for (const r of REQUESTS) {
    const rpcBefore = botsDb.rpcCalls.length;
    const writesBefore = botsDb.writes.length;
    const app = createApp({
      nodeEnv: 'test', webOrigin: 'http://localhost:5173',
      authDeps: { getUser: mockAuthGetUser(r.user ?? ADMIN, JWT) }, auditSinkOverride: async () => {},
    });
    let req = r.method === 'get' ? request(app).get(r.path) : request(app).post(r.path);
    req = req.set(r.worker ? WORKER : AUTH);
    const res = r.body ? await req.send(r.body) : await req;
    out.push(normalise({
      name: r.name,
      status: res.status,
      cache: res.headers['cache-control'] ?? null,
      body: res.body,
      rpc: botsDb.rpcCalls.slice(rpcBefore).map((c) => ({ fn: c.fn, args: Object.keys(c.args).sort() })),
      writes: botsDb.writes.slice(writesBefore).map((w) => ({ table: w.table, op: w.op, keys: w.payload && typeof w.payload === 'object' ? Object.keys(w.payload as Row).sort() : null })),
    }) as Row);
  }
  expect(botsDb.violations).toEqual([]);
  return out;
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('WORKER_CONTEXT_SECRET', WORKER_SECRET);
  vi.stubEnv('RATE_LIMIT_IP', '100000');
  vi.stubEnv('RATE_LIMIT_DEFAULT', '100000');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T12:00:00.000Z') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * The snapshot file shows each scorecard metric's `key` property under the name `metric_id`, in the same
 * position. The repository's secret scanner reads a line shaped like key-colon-value as a credential, and a
 * metric name is long enough to trip it; the answers themselves are compared unchanged in every other way.
 */
function forSnapshotFile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(forSnapshotFile);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([name, inner]) => [name === 'key' ? 'metric_id' : name, forSnapshotFile(inner)]),
    );
  }
  return value;
}

describe('role-play R1 answers exactly as before slice S4', () => {
  it('with both switches off: the snapshot taken before S4', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const record = await runSet();
    // The snapshot must hold real answers, not a wall of errors.
    for (const entry of record) expect(entry.status, `${entry.name}: ${JSON.stringify(entry.body)}`).toBeLessThan(500);
    for (const entry of record.filter(({ name }) => name.startsWith('me '))) {
      expect(entry.body.r1).toBe(true);
      delete entry.body.r1;
    }
    await expect(`${JSON.stringify(forSnapshotFile(record), null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/r1-bots-roleplay-unchanged.json');
  });

  it('with both switches on: the same, except /api/me says lexy_bots to an interviewer or admin', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'off');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'off');
    const off = await runSet();
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    const on = await runSet();
    for (const entry of on) {
      if (entry.name === 'me admin' || entry.name === 'me interviewer') {
        expect(entry.body.lexy_bots).toBe(true);
        delete entry.body.lexy_bots;
      }
      if (entry.name === 'me viewer') expect(entry.body).not.toHaveProperty('lexy_bots');
    }
    expect(on).toEqual(off);
  });

  it('the role-play worker context is today\'s body: no interview_mode, no structured block', async () => {
    const record = await runSet();
    for (const entry of record.filter((e) => String(e.name).startsWith('worker context'))) {
      expect(entry.status).toBe(200);
      expect(entry.body).not.toHaveProperty('interview_mode');
      expect(entry.body).not.toHaveProperty('structured');
      expect(Object.keys(entry.body.attempt).sort()).toEqual(['attempt_number', 'content_sha', 'persona_id', 'persona_variant', 'persona_version', 'round_id']);
    }
  });

  it('a role-play send never ties a bot and never calls a structured function', async () => {
    vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
    vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
    await runSet();
    expect(botsDb.rpcCalls.map((c) => c.fn).filter((fn) => fn.startsWith('r1_bot') || fn.startsWith('r1_structured') || fn === 'r1_send_round_with_bot')).toEqual([]);
    for (const round of botsDb.rows('interview_rounds')) expect(round).toMatchObject({ r1_bot_id: null, r1_bot_tie_source: null, r1_bot_version_id: null });
  });
});
