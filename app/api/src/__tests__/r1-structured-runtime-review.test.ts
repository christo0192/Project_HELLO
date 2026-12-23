/**
 * Slice S6 (structured Lexy bots, API runtime): the review route passes who is reading to the scoring
 * slice's projection (`GET /api/interview-rounds/:id/review`, design v3 1.3, 6.6, m11; wave-2 notes
 * "S6 MUST pass `shared: actor.shared === true` (and `false` for staff) to the review read").
 *
 * The round is scored by the real S7 scorer over the S7 test world, then read through the real route:
 * staff (admin, interviewer, and a staff viewer) get the staff projection of a structured round
 * (requirements and weights); a shared viewer (an organisation sign-in with no app role) gets the
 * shared one (neither).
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
vi.mock('../lib/r1/review.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/r1/review.js')>();
  return { ...real, readR1Review: vi.fn(real.readR1Review) };
});

import { getAuditSink, setAuditSink } from '../lib/audit.js';
import { readR1Review } from '../lib/r1/review.js';
import { r1Router } from '../routes/r1.js';
import { runR1Assessment } from '../services/r1-assessment.js';
import {
  NOW, OWNER_ID, ROUND_ID, SESSION_ID, comp, createFakeModel, mustHave, noSleep, objectsIn, scorecardFor, scriptWith,
  structuredSession, type Row, type StructuredWorld,
} from './support/r1-structured-scoring-world.js';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// ASSUMPTIONS (names the design does not fix; one place to align them)
//  A1. The route calls `readR1Review(db, actor, roundId[, nowMs])` with an actor that carries
//      `shared: true` for a shared viewer and `shared: false` for every staff user, a staff viewer
//      included (wave-2 notes, S7).
//  A2. A weight is any key containing "weight" that holds a value (the S7 tests' reading).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const STRANGER = '7e000000-0000-4000-8000-0000000000ee';
let originalSink: ReturnType<typeof getAuditSink>;

beforeEach(() => {
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
  vi.mocked(readR1Review).mockClear();
});
afterEach(() => { setAuditSink(originalSink); });

const c1 = comp('sr1');
const c2 = comp('sr2');
const check = mustHave('srchk');

/** One scored structured round (the S7 world), with the round and candidate as the route reads them. */
async function scoredWorld(): Promise<StructuredWorld> {
  const world = structuredSession({
    script: scriptWith({ checks: [check], sections: [{ name: 'sr', title: 'Shared read', topics: [c1, c2] }] }),
    scorecard: scorecardFor([c1.id, c2.id]),
  });
  const model = createFakeModel(world, (id) => ({ level: id === check.id ? null : 4, rationale: `Reason for ${id}.` }));
  await runR1Assessment(SESSION_ID, { client: world.db.client, infer: model.infer, now: () => NOW, sleep: noSleep } as never);
  const row = world.tables.assessments![0]!;
  Object.assign(world.tables.interview_rounds![0]!, { assessment_id: row.id, recommendation: row.recommendation, overall: row.overall_score });
  Object.assign(world.tables.candidates![0]!, { owner_id: OWNER_ID, role_id: world.tables.call_sessions![0]!.role_id, decision_use_blocked_at: null, parsed: null });
  mocks.db.current = world.db.client;
  return world;
}

type Reader = { id: string; appRole: 'admin' | 'interviewer' | 'viewer'; active: true; shared?: true };

function appFor(user: Reader): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).authUser = user;
    next();
  });
  app.use('/api', r1Router);
  return app;
}

function weightValues(value: unknown): unknown[] {
  return objectsIn(value).flatMap((o: Row) => Object.entries(o).filter(([k, v]) => /weight/i.test(k) && v !== null && v !== undefined).map(([, v]) => v));
}

async function readAs(user: Reader): Promise<Row> {
  const response = await request(appFor(user)).get(`/api/interview-rounds/${ROUND_ID}/review`);
  expect(response.status, response.text).toBe(200);
  expect(response.body.structured).toBeDefined();
  return response.body as Row;
}

const STAFF: Array<[string, Reader]> = [
  ['an admin', { id: STRANGER, appRole: 'admin', active: true }],
  ['the owning interviewer', { id: OWNER_ID, appRole: 'interviewer', active: true }],
  ['an interviewer who does not own the candidate (M056)', { id: STRANGER, appRole: 'interviewer', active: true }],
  ['a staff viewer', { id: STRANGER, appRole: 'viewer', active: true }],
];
const SHARED: Reader = { id: STRANGER, appRole: 'viewer', active: true, shared: true };

describe('the route says who is reading', () => {
  for (const [label, user] of STAFF) {
    it(`${label}: the review read gets shared: false`, async () => {
      await scoredWorld();
      await readAs(user);
      expect(vi.mocked(readR1Review)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(readR1Review).mock.calls[0]![1]).toMatchObject({ id: user.id, appRole: user.appRole, active: true, shared: false });
    });
  }

  it('a shared viewer: the review read gets shared: true', async () => {
    await scoredWorld();
    await readAs(SHARED);
    expect(vi.mocked(readR1Review).mock.calls[0]![1]).toMatchObject({ id: STRANGER, appRole: 'viewer', active: true, shared: true });
  });
});

describe('what reaches each reader of a structured round (m11)', () => {
  for (const [label, user] of STAFF) {
    it(`${label} sees the topics' requirements and weights`, async () => {
      await scoredWorld();
      const body = await readAs(user);
      const block = JSON.stringify(body.structured);
      for (const t of [c1, c2]) expect(block).toContain(t.requirements);
      expect(weightValues(body.structured).length).toBeGreaterThan(0);
    });
  }

  it('a shared viewer sees neither requirements, pass rules nor weights, anywhere in the answer', async () => {
    await scoredWorld();
    const body = await readAs(SHARED);
    const all = JSON.stringify(body);
    for (const t of [c1, c2, check]) expect(all).not.toContain(t.requirements);
    expect(all).not.toContain(check.pass_rule);
    expect(weightValues(body.structured)).toEqual([]);
    expect(weightValues(body.assessment?.metric_results)).toEqual([]);
    // Titles and reasons still show: the shared answer is reduced, not empty.
    for (const t of [c1, c2]) expect(JSON.stringify(body.structured)).toContain(t.title);
  });
});
