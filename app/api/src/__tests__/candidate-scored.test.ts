/**
 * GET /api/candidates/scored (lib/candidate-scored.ts): who Christy scored on given IST days. The rule
 * (latest phone assessment, counted on its IST day, a re-score once), IST midnight edges, R1 assessments
 * left out, the decision-use block (its own "withheld" figure, no verdict or score), interviewer scope,
 * the agent and job filters, counts and rows from one set (they cannot disagree, also past the row cap),
 * and fail closed on any failed read. Then the route itself: before `/:id`, its 400 and its 503.
 * Every value is invented.
 */
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { istWindow, parseScoredQuery, readScoredCandidates, type ScoredQuery, type ScoredReads, type ScoredScope } from '../lib/candidate-scored.js';
import type { LatestAssessmentRow } from '../lib/candidate-list-enrichment.js';

const OWNER = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const ROLE = '00000000-0000-4000-8000-0000000000b1';
const ROLE2 = '00000000-0000-4000-8000-0000000000b2';
const JOB = '00000000-0000-4000-8000-0000000000c1';
const cand = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sess = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface Cand { id: string; owner_id: string; role_id: string; name: string; phone_e164: string; decision_use_blocked_at: string | null; job?: string }

function world(cands: Cand[], assessments: LatestAssessmentRow[], r1: string[] = [], fail: Partial<Record<keyof ScoredReads, boolean>> = {}) {
  const calls: string[] = [];
  const reads: ScoredReads = {
    async assessmentsInWindow(start, end) {
      calls.push('window');
      if (fail.assessmentsInWindow) return null;
      return assessments.filter((a) => a.created_at >= start && a.created_at < end).map((a) => ({ candidate_id: a.candidate_id }));
    },
    async assessmentsOf(ids) {
      calls.push('all');
      if (fail.assessmentsOf) return null;
      return assessments.filter((a) => ids.includes(a.candidate_id)).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    },
    async r1SessionsAmong() {
      if (fail.r1SessionsAmong) return null;
      return new Set(r1);
    },
    async candidates(ids, scope: ScoredScope, roleId) {
      if (fail.candidates) return null;
      return cands
        .filter((c) => ids.includes(c.id) && (scope.kind === 'all' || c.owner_id === scope.ownerId) && (!roleId || c.role_id === roleId))
        .map(({ owner_id: _o, job: _j, ...c }) => ({ ...c, email: `${c.name.toLowerCase()}${String.fromCharCode(64)}example.test`, status: 'screened', created_at: '2026-12-01T00:00:00.000Z' }));
    },
    async jobsOf(ids) {
      calls.push('jobs');
      if (fail.jobsOf) return null;
      return new Map(cands.filter((c) => ids.includes(c.id) && c.job).map((c) => [c.id, c.job as string]));
    },
  };
  return { reads, calls };
}

const q = (over: Partial<ScoredQuery> = {}): ScoredQuery => ({ from: '2026-12-15', to: '2026-12-15', roleId: null, jobId: null, recommendation: null, limit: 50, ...over });
const ALL: ScoredScope = { kind: 'all' };
const noRedact = (row: Record<string, unknown>) => row;
const a = (n: number, created_at: string, recommendation: string | null, overall_score: number | null, session = sess(n)): LatestAssessmentRow => ({ id: `a-${n}-${created_at}`, candidate_id: cand(n), session_id: session, created_at, recommendation, overall_score });
const c = (n: number, over: Partial<Cand> = {}): Cand => ({ id: cand(n), owner_id: OWNER, role_id: ROLE, name: `Person${n}`, phone_e164: '+910000000000', decision_use_blocked_at: null, ...over });

describe('the query', () => {
  it('IST days, at most 31, UUID filters, the four recommendations, limit 1 to 100; anything else refused', () => {
    expect(parseScoredQuery({ from: '2026-12-01', to: '2026-12-31', recommendation: 'none', limit: '100', role_id: ROLE.toUpperCase() })).toMatchObject({ limit: 100, roleId: ROLE });
    for (const bad of [
      {}, { from: '2026-12-01' }, { from: '2026-12-02', to: '2026-12-01' }, { from: '2026-11-30', to: '2026-12-31' }, { from: '2026-02-30', to: '2026-03-01' },
      { from: '2026-12-01', to: '2026-12-01', recommendation: 'withheld' }, { from: '2026-12-01', to: '2026-12-01', limit: '101' }, { from: '2026-12-01', to: '2026-12-01', limit: '0' },
      { from: '2026-12-01', to: '2026-12-01', role_id: 'x' }, { from: '2026-12-01', to: '2026-12-01', q: 'name' }, { from: ['2026-12-01'], to: '2026-12-01' },
    ]) expect(parseScoredQuery(bad as Record<string, unknown>), JSON.stringify(bad)).toBeNull();
  });

  it('an IST day is 18:30 UTC the day before to 18:30 UTC that day', () => {
    expect(istWindow('2026-12-15', '2026-12-15')).toEqual({ start: '2026-12-14T18:30:00.000Z', end: '2026-12-15T18:30:00.000Z' });
  });
});

describe('who was scored on the IST day', () => {
  it('IST midnight edges: 00:00 IST is in, 23:59 IST is in, the minute after is the next day', async () => {
    const w = world([c(1), c(2), c(3), c(4)], [
      a(1, '2026-12-14T18:30:00.000Z', 'advance', 80), // 00:00 IST on the 15th
      a(2, '2026-12-15T18:29:59.000Z', 'hold', 60), // 23:59:59 IST on the 15th
      a(3, '2026-12-14T18:29:59.000Z', 'reject', 20), // 23:59:59 IST on the 14th
      a(4, '2026-12-15T18:30:00.000Z', 'advance', 90), // 00:00 IST on the 16th
    ]);
    const r = await readScoredCandidates(w.reads, q(), ALL, noRedact);
    expect(r?.rows.map((x) => x.id)).toEqual([cand(2), cand(1)]);
    expect(r?.counts).toEqual({ total: 2, advance: 1, hold: 1, reject: 0, none: 0, withheld: 0 });
  });

  it('a re-scored candidate counts once, on the day of the newest score, with that verdict', async () => {
    const w = world([c(1), c(2)], [
      a(1, '2026-12-15T05:00:00.000Z', 'hold', 60),
      a(1, '2026-12-15T09:00:00.000Z', 'advance', 85),
      a(2, '2026-12-15T05:00:00.000Z', 'reject', 30), // re-scored the next day: not in the 15th
      a(2, '2026-12-16T05:00:00.000Z', 'hold', 55),
    ]);
    const r = await readScoredCandidates(w.reads, q(), ALL, noRedact);
    expect(r?.rows).toEqual([expect.objectContaining({ id: cand(1), recommendation: 'advance', overall_score: 85, scored_at: '2026-12-15T09:00:00.000Z' })]);
    expect(r?.counts.total).toBe(1);
    const next = await readScoredCandidates(w.reads, q({ from: '2026-12-16', to: '2026-12-16' }), ALL, noRedact);
    expect(next?.rows.map((x) => [x.id, x.recommendation])).toEqual([[cand(2), 'hold']]);
  });

  it('an R1 (Lexy) assessment is never the verdict: the phone one before it is, on its own day', async () => {
    const w = world([c(1)], [a(1, '2026-12-14T05:00:00.000Z', 'hold', 60), a(1, '2026-12-15T05:00:00.000Z', 'advance', 90, sess(99))], [sess(99)]);
    expect((await readScoredCandidates(w.reads, q(), ALL, noRedact))?.counts.total).toBe(0);
    const day14 = await readScoredCandidates(w.reads, q({ from: '2026-12-14', to: '2026-12-14' }), ALL, noRedact);
    expect(day14?.rows.map((x) => [x.id, x.recommendation])).toEqual([[cand(1), 'hold']]);
  });

  it('a blocked candidate (an appeal) counts as withheld, carries no verdict or score, and no verdict filter selects it', async () => {
    const w = world([c(1, { decision_use_blocked_at: '2026-12-10T00:00:00Z' }), c(2)], [a(1, '2026-12-15T05:00:00.000Z', 'advance', 90), a(2, '2026-12-15T06:00:00.000Z', 'advance', 70)]);
    const r = await readScoredCandidates(w.reads, q(), ALL, noRedact);
    expect(r?.counts).toEqual({ total: 2, advance: 1, hold: 0, reject: 0, none: 0, withheld: 1 });
    expect(r?.rows.find((x) => x.id === cand(1))).toMatchObject({ recommendation: null, overall_score: null, scores_withheld: true });
    const selects = await readScoredCandidates(w.reads, q({ recommendation: 'advance' }), ALL, noRedact);
    expect(selects?.rows.map((x) => x.id)).toEqual([cand(2)]);
    expect((await readScoredCandidates(w.reads, q({ recommendation: 'none' }), ALL, noRedact))?.rows).toEqual([]);
  });

  it('an interviewer sees and counts only their own candidates; the phone redaction is the caller\'s', async () => {
    const w = world([c(1), c(2, { owner_id: OTHER })], [a(1, '2026-12-15T05:00:00.000Z', 'advance', 80), a(2, '2026-12-15T06:00:00.000Z', 'advance', 80)]);
    const r = await readScoredCandidates(w.reads, q(), { kind: 'owner', ownerId: OWNER }, (row) => ({ ...row, phone_e164: null }));
    expect(r?.counts.total).toBe(1);
    expect(r?.rows).toEqual([expect.objectContaining({ id: cand(1), phone_e164: null, name: 'Person1' })]);
  });

  it('agent and job filters narrow the set itself, counts included', async () => {
    const w = world([c(1, { job: JOB }), c(2, { role_id: ROLE2, job: JOB }), c(3)], [1, 2, 3].map((n) => a(n, '2026-12-15T05:00:00.000Z', 'advance', 80)));
    expect((await readScoredCandidates(w.reads, q({ roleId: ROLE }), ALL, noRedact))?.counts.total).toBe(2);
    const job = await readScoredCandidates(w.reads, q({ jobId: JOB }), ALL, noRedact);
    expect(job?.rows.map((x) => x.id).sort()).toEqual([cand(1), cand(2)]);
    expect(job?.counts.total).toBe(2);
  });

  it('over the cap: counts cover the whole set, rows are cut, matched equals the count it narrows to', async () => {
    const cands = Array.from({ length: 130 }, (_, i) => c(i + 1));
    const rows = cands.map((x, i) => a(i + 1, `2026-12-15T0${i % 10}:00:00.000Z`, i % 3 === 0 ? 'advance' : i % 3 === 1 ? 'hold' : null, 50));
    const w = world(cands, rows);
    const all = await readScoredCandidates(w.reads, q({ limit: 100 }), ALL, noRedact);
    expect(all).toMatchObject({ matched: 130, truncated: true });
    expect(all?.rows).toHaveLength(100);
    expect(all?.counts).toMatchObject({ total: 130, advance: 44, hold: 43, none: 43 });
    for (const rec of ['advance', 'hold', 'none'] as const) {
      const r = await readScoredCandidates(w.reads, q({ recommendation: rec, limit: 10 }), ALL, noRedact);
      expect(r?.matched, rec).toBe(r?.counts[rec]);
      expect(r?.rows).toHaveLength(10);
    }
  });

  it('any failed read is a failure (the route\'s 503), never zeros', async () => {
    for (const key of ['assessmentsInWindow', 'assessmentsOf', 'r1SessionsAmong', 'candidates', 'jobsOf'] as const) {
      const w = world([c(1, { job: JOB })], [a(1, '2026-12-15T05:00:00.000Z', 'advance', 80)], [], { [key]: true });
      expect(await readScoredCandidates(w.reads, q({ jobId: JOB }), ALL, noRedact), key).toBeNull();
    }
  });

  it('nothing scored in the window answers empty counts without reading further', async () => {
    const w = world([c(1)], [a(1, '2026-12-01T05:00:00.000Z', 'advance', 80)]);
    expect(await readScoredCandidates(w.reads, q(), ALL, noRedact)).toMatchObject({ counts: { total: 0 }, rows: [], matched: 0 });
    expect(w.calls).toEqual(['window']);
  });
});

// ── the route ────────────────────────────────────────────────────────────

vi.mock('../lib/supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));
const { candidatesRouter } = await import('../routes/candidates.js');
const { supabase } = await import('../lib/supabase.js');
const { createRequireAuth, mockAuthGetUser } = await import('../lib/auth.js');
const { finalErrorHandler } = await import('../lib/validation.js');

const TOKEN = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ', 'sig'].join('.');

/** A PostgREST builder double: every call chains; awaiting it answers the table's result. */
function builder(result: { data: unknown; error: unknown }, seen: string[]): unknown {
  const self: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'is', 'not', 'gte', 'lt', 'order', 'range', 'limit']) {
    self[m] = (...args: unknown[]) => {
      seen.push(`${m}(${args.map((x) => (typeof x === 'string' ? x : '')).join(',')})`);
      return self;
    };
  }
  self.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
  return self;
}

function app(role: 'admin' | 'viewer' = 'admin') {
  const a = express();
  a.use(express.json());
  a.use(createRequireAuth({ getUser: mockAuthGetUser({ id: OWNER, email: 'staff' + String.fromCharCode(64) + 'example.test', aal: 'aal2', active: true, appRole: role, orgId: null }, TOKEN) }));
  a.use('/api/candidates', candidatesRouter);
  a.use(finalErrorHandler);
  return a;
}

describe('GET /api/candidates/scored', () => {
  it('is not read as a candidate id; filters assessments by created_at in the IST window', async () => {
    const seen: string[] = [];
    vi.mocked(supabase.from).mockImplementation(() => builder({ data: [], error: null }, seen) as never);
    const res = await request(app('viewer')).get('/api/candidates/scored?from=2026-12-15&to=2026-12-15').set({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ counts: { total: 0 }, rows: [], window: { start: '2026-12-14T18:30:00.000Z', end: '2026-12-15T18:30:00.000Z' } });
    expect(seen).toContain('gte(created_at,2026-12-14T18:30:00.000Z)');
    expect(seen).toContain('lt(created_at,2026-12-15T18:30:00.000Z)');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('a bad window is a 400; a failed read is a 503', async () => {
    const seen: string[] = [];
    vi.mocked(supabase.from).mockImplementation(() => builder({ data: null, error: { message: 'down' } }, seen) as never);
    expect((await request(app()).get('/api/candidates/scored?from=2026-12-15').set({ Authorization: `Bearer ${TOKEN}` })).status).toBe(400);
    const res = await request(app()).get('/api/candidates/scored?from=2026-12-15&to=2026-12-15').set({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });
});
