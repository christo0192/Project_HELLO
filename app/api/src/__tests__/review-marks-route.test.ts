/**
 * PUT/DELETE /api/review-marks/phone/:sessionId and /api/review-marks/r1/:roundId (0171).
 *
 * What this pins: who may mark and undo (the note rule: admin and interviewer, any candidate; viewers
 * and shared viewers never), what can be marked (a finished phone screening
 * that is not an R1 attempt; a finished R1 round), that both are idempotent with the first marker's who
 * and when kept, that an audit row is written only when the state changed, and that a failed read is a
 * 503, never a guess.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

type Row = Record<string, unknown>;

const db = vi.hoisted(() => {
  const state = {
    tables: {} as Record<string, Row[]>,
    /** `${table}:${op}` that answer an error. */
    fail: new Set<string>(),
    calls: [] as string[],
    /** Runs before a `table:op` executes, to model what another request does meanwhile. */
    before: {} as Record<string, () => void>,
  };
  const PK: Record<string, string> = { phone_review_marks: 'session_id', r1_review_marks: 'round_id' };

  function builder(table: string) {
    let op: 'select' | 'upsert' | 'delete' | 'update' = 'select';
    let payload: Row | null = null;
    let ignoreDuplicates = false;
    let returning = false;
    let single = false;
    const filters: Array<(row: Row) => boolean> = [];
    const orders: Array<[string, boolean]> = [];
    let limit: number | null = null;

    const run = () => {
      state.calls.push(`${table}:${op}`);
      const hook = state.before[`${table}:${op}`];
      if (hook) {
        delete state.before[`${table}:${op}`];
        hook();
      }
      if (state.fail.has(`${table}:${op}`)) return { data: null, error: { message: 'boom' } };
      const rows = (state.tables[table] ??= []);
      if (op === 'upsert') {
        const key = PK[table]!;
        const existing = rows.find((row) => row[key] === payload![key]);
        if (existing) {
          if (!ignoreDuplicates) Object.assign(existing, payload);
          return { data: returning ? [] : null, error: null };
        }
        const row = { reviewed_at: `2026-12-10T10:00:0${rows.length}.000Z`, ...payload };
        rows.push(row);
        return { data: returning ? [{ ...row }] : null, error: null };
      }
      let hit = rows.filter((row) => filters.every((f) => f(row)));
      if (op === 'update') {
        for (const row of hit) Object.assign(row, payload);
        return { data: returning ? hit.map((row) => ({ ...row })) : null, error: null };
      }
      if (op === 'delete') {
        state.tables[table] = rows.filter((row) => !hit.includes(row));
        return { data: returning ? hit.map((row) => ({ ...row })) : null, error: null };
      }
      for (const [column, ascending] of [...orders].reverse()) {
        hit = [...hit].sort((a, b) => ((a[column] as number) > (b[column] as number) ? 1 : -1) * (ascending ? 1 : -1));
      }
      if (limit !== null) hit = hit.slice(0, limit);
      if (single) return { data: hit[0] ? { ...hit[0] } : null, error: null };
      return { data: hit.map((row) => ({ ...row })), error: null };
    };

    const b: Record<string, unknown> = {
      select: () => { if (op !== 'select') returning = true; return b; },
      eq: (column: string, value: unknown) => { filters.push((row) => row[column] === value); return b; },
      in: (column: string, values: unknown[]) => { filters.push((row) => values.includes(row[column])); return b; },
      order: (column: string, opts?: { ascending?: boolean }) => { orders.push([column, opts?.ascending !== false]); return b; },
      limit: (n: number) => { limit = n; return b; },
      maybeSingle: () => { single = true; return b; },
      upsert: (row: Row, opts?: { ignoreDuplicates?: boolean }) => { op = 'upsert'; payload = row; ignoreDuplicates = opts?.ignoreDuplicates === true; return b; },
      delete: () => { op = 'delete'; return b; },
      update: (patch: Row) => { op = 'update'; payload = patch; return b; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return b;
  }
  return { state, client: { from: (table: string) => builder(table) } };
});

vi.mock('../lib/supabase.js', () => ({ supabase: db.client, RESUME_BUCKET: 'resumes_v2' }));

import { viewerReadOnly } from '../lib/rbac.js';
import { sharedViewerGate } from '../lib/shared-viewer-routes.js';
import { getAuditSink, setAuditSink, type AuditEntry } from '../lib/audit.js';
import { reviewMarksRouter, r1RoundFinished } from '../routes/review-marks.js';

const OWNER = '40000000-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-000000000001';
const CANDIDATE = '10000000-0000-4000-8000-000000000001';
const PHONE = '30000000-0000-4000-8000-000000000001';
const LIVE_PHONE = '30000000-0000-4000-8000-000000000002';
const R1_SESSION = '30000000-0000-4000-8000-000000000003';
const ROUND = '20000000-0000-4000-8000-000000000001';
const ATTEMPT_1 = '30000000-0000-4000-8000-000000000011';
const ATTEMPT_2 = '30000000-0000-4000-8000-000000000012';
const MISSING = '90000000-0000-4000-8000-000000000009';

type Role = 'admin' | 'interviewer' | 'viewer';

function appFor(role: Role, id = OWNER, shared = false) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id, appRole: role, active: true, ...(shared ? { shared: true } : {}) };
    next();
  });
  app.use(sharedViewerGate, viewerReadOnly, express.json());
  app.use('/api/review-marks', reviewMarksRouter);
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: 'internal' }); });
  return app;
}

const put = (path: string, role: Role = 'admin', id = OWNER, shared = false) => request(appFor(role, id, shared)).put(`/api/review-marks/${path}`);
const del = (path: string, role: Role = 'admin', id = OWNER, shared = false) => request(appFor(role, id, shared)).delete(`/api/review-marks/${path}`);

let audits: AuditEntry[] = [];
let previousSink: ReturnType<typeof getAuditSink>;

beforeEach(() => {
  db.state.tables = {
    candidates: [{ id: CANDIDATE, owner_id: OWNER }],
    call_sessions: [
      { id: PHONE, candidate_id: CANDIDATE, status: 'completed', interview_round_id: null },
      { id: LIVE_PHONE, candidate_id: CANDIDATE, status: 'in_progress', interview_round_id: null },
      { id: R1_SESSION, candidate_id: CANDIDATE, status: 'completed', interview_round_id: ROUND },
    ],
    interview_round_attempts: [
      { session_id: ATTEMPT_1, round_id: ROUND, attempt_number: 1, counted: true, created_at: '2026-12-01T00:00:00Z' },
      { session_id: R1_SESSION, round_id: ROUND, attempt_number: 2, counted: false, created_at: '2026-12-02T00:00:00Z' },
    ],
    interview_rounds: [{ id: ROUND, candidate_id: CANDIDATE, status: 'completed', attempts_counted: 1, expires_at: '2099-01-01T00:00:00Z' }],
    phone_review_marks: [],
    r1_review_marks: [],
  };
  db.state.fail = new Set();
  db.state.calls = [];
  db.state.before = {};
  audits = [];
  previousSink = getAuditSink();
  setAuditSink(async (entry) => { audits.push(entry); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setAuditSink(previousSink);
  vi.restoreAllMocks();
});

describe('a phone screening', () => {
  it('marks it reviewed in one request, with who and when', async () => {
    const res = await put(`phone/${PHONE}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ review_mark: { reviewed_at: expect.any(String), reviewed_by: OWNER } });
    expect(db.state.tables.phone_review_marks).toEqual([expect.objectContaining({ session_id: PHONE, candidate_id: CANDIDATE, reviewed_by: OWNER })]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ event: 'resource.update', metadata: { resource: 'phone_review_mark', action: 'mark', session_id: expect.any(String) } });
  });

  it('keeps the first who and when on a second mark, a colleague\'s too, and audits nothing more', async () => {
    const first = await put(`phone/${PHONE}`);
    const again = await put(`phone/${PHONE}`, 'admin', OTHER);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(db.state.tables.phone_review_marks).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('undoes in one request, idempotently, and audits only the undo that removed a mark', async () => {
    await put(`phone/${PHONE}`);
    const undo = await del(`phone/${PHONE}`);
    expect(undo.status).toBe(200);
    expect(undo.body).toEqual({ review_mark: null });
    expect(db.state.tables.phone_review_marks).toEqual([]);
    const again = await del(`phone/${PHONE}`);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ review_mark: null });
    expect(audits.map((a) => [a.event, (a.metadata as Row).action])).toEqual([['resource.update', 'mark'], ['resource.delete', 'undo']]);
  });

  it('refuses a session that has not finished, and an R1 attempt, as not reviewable', async () => {
    expect((await put(`phone/${LIVE_PHONE}`)).body).toEqual({ error: 'not_reviewable' });
    expect((await put(`phone/${LIVE_PHONE}`)).status).toBe(409);
    expect((await put(`phone/${R1_SESSION}`)).status).toBe(409);
    // An attempt row alone (no interview_round_id on the session) still makes it R1.
    db.state.tables.call_sessions!.push({ id: ATTEMPT_1, candidate_id: CANDIDATE, status: 'completed', interview_round_id: null });
    expect((await put(`phone/${ATTEMPT_1}`)).status).toBe(409);
    expect(db.state.tables.phone_review_marks).toEqual([]);
  });

  it('answers 400 for an id that is not a uuid, and 404 for a missing session', async () => {
    expect((await put('phone/not-a-uuid')).status).toBe(400);
    expect((await put(`phone/${MISSING}`)).status).toBe(404);
  });

  it('answers 503, never a guess, when the session read fails', async () => {
    db.state.fail.add('call_sessions:select');
    expect((await put(`phone/${PHONE}`)).status).toBe(503);
    expect(db.state.tables.phone_review_marks).toEqual([]);
  });
});

describe('who may mark and undo', () => {
  it('lets the owning interviewer mark and undo', async () => {
    expect((await put(`phone/${PHONE}`, 'interviewer', OWNER)).status).toBe(200);
    expect((await del(`phone/${PHONE}`, 'interviewer', OWNER)).status).toBe(200);
    expect((await put(`r1/${ROUND}`, 'interviewer', OWNER)).status).toBe(200);
    expect((await del(`r1/${ROUND}`, 'interviewer', OWNER)).status).toBe(200);
  });

  it('lets an interviewer who does not own the candidate mark and undo, the mark in their name (M056)', async () => {
    expect((await put(`phone/${PHONE}`, 'interviewer', OTHER)).status).toBe(200);
    expect((await put(`r1/${ROUND}`, 'interviewer', OTHER)).status).toBe(200);
    expect(db.state.tables.phone_review_marks).toMatchObject([{ session_id: PHONE, candidate_id: CANDIDATE, reviewed_by: OTHER }]);
    expect(db.state.tables.r1_review_marks).toMatchObject([{ round_id: ROUND, reviewed_by: OTHER }]);
    // Someone else's mark too, as an admin may.
    db.state.tables.phone_review_marks = [{ session_id: PHONE, candidate_id: CANDIDATE, reviewed_by: OWNER, reviewed_at: '2026-12-10T00:00:00Z' }];
    expect((await del(`phone/${PHONE}`, 'interviewer', OTHER)).status).toBe(200);
    expect(db.state.tables.phone_review_marks).toEqual([]);
  });

  it('answers an interviewer 404 for a missing session or round, as an admin, with nothing written', async () => {
    expect((await put(`phone/${MISSING}`, 'interviewer', OWNER)).status).toBe(404);
    expect((await put(`r1/${MISSING}`, 'interviewer', OWNER)).status).toBe(404);
    expect(db.state.tables.phone_review_marks).toEqual([]);
    expect(db.state.tables.r1_review_marks).toEqual([]);
  });

  it('refuses a staff viewer every write', async () => {
    for (const res of [await put(`phone/${PHONE}`, 'viewer'), await del(`phone/${PHONE}`, 'viewer'), await put(`r1/${ROUND}`, 'viewer'), await del(`r1/${ROUND}`, 'viewer')]) {
      expect(res.status).toBe(403);
    }
    expect(db.state.calls).toEqual([]);
  });

  it('refuses a shared viewer every write before any read', async () => {
    for (const res of [await put(`phone/${PHONE}`, 'viewer', OTHER, true), await del(`r1/${ROUND}`, 'viewer', OTHER, true)]) {
      expect(res.status).toBe(403);
    }
    expect(db.state.calls).toEqual([]);
  });
});

describe('an R1 round', () => {
  it('marks a finished round reviewed, recording its newest counted attempt', async () => {
    db.state.tables.interview_round_attempts!.push({ session_id: ATTEMPT_2, round_id: ROUND, attempt_number: 2, counted: true, created_at: '2026-12-03T00:00:00Z' });
    const res = await put(`r1/${ROUND}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ review_mark: { reviewed_at: expect.any(String), reviewed_by: OWNER, attempt_session_id: ATTEMPT_2, stale: false } });
    expect(db.state.tables.r1_review_marks).toEqual([expect.objectContaining({ round_id: ROUND, attempt_session_id: ATTEMPT_2 })]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ event: 'resource.update', metadata: { resource: 'r1_review_mark', action: 'mark', round_id: expect.any(String) } });
  });

  it('is idempotent both ways', async () => {
    const first = await put(`r1/${ROUND}`);
    expect((await put(`r1/${ROUND}`, 'admin', OTHER)).body).toEqual(first.body);
    expect((await del(`r1/${ROUND}`)).body).toEqual({ review_mark: null });
    expect((await del(`r1/${ROUND}`)).body).toEqual({ review_mark: null });
    expect(audits).toHaveLength(2);
  });

  it('replaces a stale mark, made before a newer attempt finished, with the new press', async () => {
    db.state.tables.r1_review_marks = [{ round_id: ROUND, attempt_session_id: ATTEMPT_1, reviewed_by: OTHER, reviewed_at: '2026-12-01T00:00:00.000Z' }];
    db.state.tables.interview_round_attempts!.push({ session_id: ATTEMPT_2, round_id: ROUND, attempt_number: 2, counted: true, created_at: '2026-12-03T00:00:00Z' });
    const res = await put(`r1/${ROUND}`);
    expect(res.status).toBe(200);
    expect(res.body.review_mark).toMatchObject({ reviewed_by: OWNER, attempt_session_id: ATTEMPT_2, stale: false });
    expect(db.state.tables.r1_review_marks).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('refuses a round that has not finished, and one that ended with nothing counted', async () => {
    db.state.tables.interview_rounds![0] = { id: ROUND, candidate_id: CANDIDATE, status: 'in_progress', attempts_counted: 1, expires_at: '2099-01-01T00:00:00Z' };
    expect((await put(`r1/${ROUND}`)).status).toBe(409);
    db.state.tables.interview_rounds![0] = { id: ROUND, candidate_id: CANDIDATE, status: 'cancelled', attempts_counted: 0, expires_at: '2099-01-01T00:00:00Z' };
    expect((await put(`r1/${ROUND}`)).status).toBe(409);
    expect(db.state.tables.r1_review_marks).toEqual([]);
  });

  it('answers 404 for a missing round, and 503 when the round read fails', async () => {
    expect((await put(`r1/${MISSING}`)).status).toBe(404);
    db.state.fail.add('interview_rounds:select');
    expect((await put(`r1/${ROUND}`)).status).toBe(503);
  });
});

describe('r1RoundFinished, the queue\'s FINISHED', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  it.each([
    [{ status: 'completed', attempts_counted: 0 }, true],
    [{ status: 'expired', attempts_counted: 1 }, true],
    [{ status: 'cancelled', attempts_counted: 1 }, true],
    [{ status: 'expired', attempts_counted: 0 }, false],
    [{ status: 'cancelled', attempts_counted: 0 }, false],
    [{ status: 'in_progress', attempts_counted: 1, expires_at: '2099-01-01T00:00:00Z' }, false],
    [{ status: 'invited', attempts_counted: 1, expires_at: '2026-12-01T00:00:00Z' }, true],
    [{ status: 'invited', attempts_counted: 0, expires_at: '2026-12-01T00:00:00Z' }, false],
  ])('%o is finished: %s', (round, finished) => {
    expect(r1RoundFinished(round, now)).toBe(finished);
  });
});

describe("a scored phone screening that did not complete (the list judges the latest scorecard's session)", () => {
  const SWEPT = '30000000-0000-4000-8000-000000000021';
  const UNSCORED_EXPIRED = '30000000-0000-4000-8000-000000000022';

  beforeEach(() => {
    db.state.tables.call_sessions!.push(
      { id: SWEPT, candidate_id: CANDIDATE, status: 'expired', interview_round_id: null },
      { id: UNSCORED_EXPIRED, candidate_id: CANDIDATE, status: 'expired', interview_round_id: null },
    );
    db.state.tables.assessments = [{ id: 'a-swept', session_id: SWEPT, candidate_id: CANDIDATE }];
  });

  it('marks an expired session the partial-scoring sweep scored', async () => {
    const res = await put(`phone/${SWEPT}`);
    expect(res.status).toBe(200);
    expect(db.state.tables.phone_review_marks).toEqual([expect.objectContaining({ session_id: SWEPT })]);
  });

  it('still refuses an expired session nobody scored', async () => {
    expect((await put(`phone/${UNSCORED_EXPIRED}`)).status).toBe(409);
  });
});

describe('an R1 round that re-opens while a mark is on its way', () => {
  it('takes the mark back and answers 409', async () => {
    db.state.before['r1_review_marks:upsert'] = () => {
      // A retake lands first: the round is open again (the trigger had nothing to clear yet).
      db.state.tables.interview_rounds![0] = { ...db.state.tables.interview_rounds![0], status: 'invited', expires_at: '2099-01-01T00:00:00Z' };
    };
    const res = await put(`r1/${ROUND}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'not_reviewable' });
    expect(db.state.tables.r1_review_marks).toEqual([]);
    expect(audits).toEqual([]);
  });
});

describe('two presses on a stale R1 mark at once', () => {
  it("answers the winner's fresh mark to the press whose swap matched nothing", async () => {
    db.state.tables.r1_review_marks = [{ round_id: ROUND, attempt_session_id: ATTEMPT_1, reviewed_by: OTHER, reviewed_at: '2026-12-01T00:00:00.000Z' }];
    db.state.tables.interview_round_attempts!.push({ session_id: ATTEMPT_2, round_id: ROUND, attempt_number: 2, counted: true, created_at: '2026-12-03T00:00:00Z' });
    db.state.before['r1_review_marks:update'] = () => {
      db.state.tables.r1_review_marks![0] = { round_id: ROUND, attempt_session_id: ATTEMPT_2, reviewed_by: OTHER, reviewed_at: '2026-12-10T08:00:00.000Z' };
    };
    const res = await put(`r1/${ROUND}`);
    expect(res.status).toBe(200);
    expect(res.body.review_mark).toEqual({ reviewed_at: '2026-12-10T08:00:00.000Z', reviewed_by: OTHER, attempt_session_id: ATTEMPT_2, stale: false });
    expect(audits).toEqual([]);
  });
});

describe('when the audit cannot be written, the change is undone (state and audit never disagree)', () => {
  beforeEach(() => {
    setAuditSink(async () => { throw new Error('audit sink down'); });
  });

  it('phone mark: answers 500 and leaves no mark', async () => {
    expect((await put(`phone/${PHONE}`)).status).toBe(500);
    expect(db.state.tables.phone_review_marks).toEqual([]);
  });

  it('phone undo: answers 500 and puts the mark back as it was', async () => {
    const before = { session_id: PHONE, candidate_id: CANDIDATE, reviewed_by: OTHER, reviewed_at: '2026-12-09T00:00:00.000Z' };
    db.state.tables.phone_review_marks = [{ ...before }];
    expect((await del(`phone/${PHONE}`)).status).toBe(500);
    expect(db.state.tables.phone_review_marks).toEqual([expect.objectContaining(before)]);
  });

  it('R1 mark: answers 500 and leaves no mark', async () => {
    expect((await put(`r1/${ROUND}`)).status).toBe(500);
    expect(db.state.tables.r1_review_marks).toEqual([]);
  });

  it('R1 mark over a stale one: answers 500 and puts the stale mark back', async () => {
    const before = { round_id: ROUND, attempt_session_id: ATTEMPT_1, reviewed_by: OTHER, reviewed_at: '2026-12-01T00:00:00.000Z' };
    db.state.tables.r1_review_marks = [{ ...before }];
    db.state.tables.interview_round_attempts!.push({ session_id: ATTEMPT_2, round_id: ROUND, attempt_number: 2, counted: true, created_at: '2026-12-03T00:00:00Z' });
    expect((await put(`r1/${ROUND}`)).status).toBe(500);
    expect(db.state.tables.r1_review_marks).toEqual([expect.objectContaining(before)]);
  });

  it('R1 undo: answers 500 and puts the mark back as it was', async () => {
    const before = { round_id: ROUND, attempt_session_id: ATTEMPT_1, reviewed_by: OTHER, reviewed_at: '2026-12-09T00:00:00.000Z' };
    db.state.tables.r1_review_marks = [{ ...before }];
    expect((await del(`r1/${ROUND}`)).status).toBe(500);
    expect(db.state.tables.r1_review_marks).toEqual([expect.objectContaining(before)]);
  });
});
