/**
 * GET /api/candidates/ashby-jobs — the Ashby jobs the Candidates page filters by.
 *
 * The owner (2026-12-07) wants the Candidates dropdown to list Ashby jobs by
 * name and show the candidates who came through the chosen job. One HIKU role
 * can be mapped to several Ashby jobs (an India job and a US job on one role),
 * so the role filter cannot tell them apart. This read gives the page every
 * NON-archived mapping with exactly four fields; each list row's
 * `ashby_job_id` names one of them.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { createRealEngineDeps } from '../lib/ta-pending-agent/data.js';
import { isSharedViewerRoute, SHARED_VIEWER_ROUTES } from '../lib/shared-viewer-routes.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = 'Bearer ' + JWT;

const admin: AuthUser = {
  id: 'user-admin-0000-0000-000000000001', email: 'admin@example.com',
  aal: 'aal2', active: true, appRole: 'admin', orgId: 'org-0000-0000-0000-000000000001',
};
const viewer: AuthUser = { ...admin, id: 'user-view-0000-0000-000000000003', appRole: 'viewer' };
const interviewer: AuthUser = { ...admin, id: 'user-int-0000-0000-000000000002', appRole: 'interviewer' };

const mockFrom = vi.fn();
const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
const fromCalls: string[] = [];

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (...a: unknown[]) => mockFrom(...a) },
  RESUME_BUCKET: 'resumes_v2',
}));

type Answer = { data: unknown; error: unknown };

/** A chainable PostgREST double; `answer(range)` decides each page's result. */
function chain(table: string, answer: (range: [number, number] | null) => Answer): Record<string, unknown> {
  let range: [number, number] | null = null;
  const c: Record<string, unknown> = {};
  const methods = ['select', 'eq', 'in', 'is', 'not', 'order', 'limit', 'neq', 'gt', 'gte', 'lt', 'lte', 'single', 'maybeSingle'];
  for (const m of methods) {
    c[m] = (...args: unknown[]) => { calls.push({ table, method: m, args }); return c; };
  }
  c.range = (from: number, to: number) => { calls.push({ table, method: 'range', args: [from, to] }); range = [from, to]; return c; };
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve().then(() => answer(range)).then(resolve, reject);
  return c;
}

function configure(tables: Record<string, Answer | ((range: [number, number] | null) => Answer)>): void {
  mockFrom.mockImplementation((table: string) => {
    fromCalls.push(table);
    const t = tables[table];
    return chain(table, typeof t === 'function' ? t : () => t ?? { data: null, error: null });
  });
}

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) },
    auditSinkOverride: async () => {},
  });
}

const ok = (data: unknown): Answer => ({ data, error: null });

const ROLE_US = '11111111-1111-4111-8111-111111111111';
const JOB_INDIA = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_US = 'aaaaaaaa-0000-4000-8000-000000000002';
const JOB_R1 = 'aaaaaaaa-0000-4000-8000-000000000003';

/** Rows as the database holds them: more columns than the route may pass on. */
const MAPPINGS = [
  {
    id: JOB_INDIA, label: 'Example Advisor - India', status: 'paused', role_id: ROLE_US,
    external_job_id: 'ext-job-india', owner_id: admin.id, ai_screening_stage_id: 'stage-1', mapping_kind: 'phone_screen',
  },
  {
    id: JOB_US, label: '  Example Advisor - US  ', status: 'enabled', role_id: ROLE_US,
    external_job_id: 'ext-job-us', owner_id: admin.id, ai_screening_stage_id: 'stage-2', mapping_kind: 'phone_screen',
  },
  // An AI Interview mapping: no role, still a job candidates flow through.
  {
    id: JOB_R1, label: null, status: 'drift', role_id: null,
    external_job_id: 'ext-job-r1', owner_id: admin.id, ai_screening_stage_id: null, mapping_kind: 'r1_interview',
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  fromCalls.length = 0;
});

describe('GET /api/candidates/ashby-jobs', () => {
  it('answers { jobs } with exactly id, name (trimmed label or null), status and role_id', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['jobs']);
    expect(res.body.jobs).toEqual([
      { id: JOB_INDIA, name: 'Example Advisor - India', status: 'paused', role_id: ROLE_US },
      { id: JOB_US, name: 'Example Advisor - US', status: 'enabled', role_id: ROLE_US },
      { id: JOB_R1, name: null, status: 'drift', role_id: null },
    ]);
    for (const job of res.body.jobs) expect(Object.keys(job).sort()).toEqual(['id', 'name', 'role_id', 'status']);
    // Nothing else from the row crosses the boundary.
    const blob = JSON.stringify(res.body);
    expect(blob).not.toMatch(/ext-job|stage-|owner|mapping_kind|r1_interview/);
  });

  it('reads only the four columns, and only NON-archived mappings, of any kind', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(calls).toContainEqual({ table: 'ashby_job_mappings', method: 'select', args: ['id, label, status, role_id'] });
    expect(calls).toContainEqual({ table: 'ashby_job_mappings', method: 'is', args: ['archived_at', null] });
    // No mapping_kind filter: an AI Interview mapping is listed too.
    expect(calls.filter((c) => c.method === 'eq' && c.args[0] === 'mapping_kind')).toEqual([]);
    // It reads mappings and nothing else (no candidate, no Ashby call, no audit row).
    expect(new Set(fromCalls)).toEqual(new Set(['ashby_job_mappings']));
  });

  it('a blank label is null; an unknown status is dropped (no row can be attributed to it)', async () => {
    configure({
      ashby_job_mappings: ok([
        { id: JOB_INDIA, label: '   ', status: 'paused', role_id: ROLE_US },
        { id: JOB_US, label: 'Example', status: 'some_future_status', role_id: ROLE_US },
      ]),
    });
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.body.jobs).toEqual([{ id: JOB_INDIA, name: null, status: 'paused', role_id: ROLE_US }]);
  });

  it('an empty workspace is an empty list', async () => {
    configure({ ashby_job_mappings: ok([]) });
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jobs: [] });
  });

  it('a viewer may read it, unscoped, like an admin', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    const res = await request(appFor(viewer)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'eq' && c.args[0] === 'owner_id')).toEqual([]);
  });

  it('an admin is not owner-scoped', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(calls.filter((c) => c.method === 'eq' && c.args[0] === 'owner_id')).toEqual([]);
  });

  it('an interviewer gets every mapping, unscoped, like an admin (M056)', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    const res = await request(appFor(interviewer)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'eq' && c.args[0] === 'owner_id')).toEqual([]);
  });

  it('the Priority assistant (M059) offers its model the same jobs as this route, for an admin and an interviewer', async () => {
    configure({ ashby_job_mappings: ok([...MAPPINGS, { id: 'x', label: 'Odd', status: 'some_future_status', role_id: null }]) });
    const filters = () => calls.filter((c) => ['eq', 'is', 'in', 'not', 'neq'].includes(c.method));
    for (const user of [admin, interviewer]) {
      calls.length = 0;
      const page = await request(appFor(user)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
      const pageFilters = filters();
      calls.length = 0;
      const offered = await createRealEngineDeps().readJobs({ id: user.id, appRole: user.appRole });
      expect(offered, user.appRole).toEqual(page.body.jobs.map((j: { id: string; name: string | null }) => ({ id: j.id, name: j.name })));
      expect(offered).toHaveLength(3);
      expect(filters(), user.appRole).toEqual(pageFilters);
    }
  });

  it('a database error is an error response, never an empty list', async () => {
    configure({ ashby_job_mappings: { data: null, error: { message: 'boom' } } });
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.body).not.toHaveProperty('jobs');
  });

  it('pages past the PostgREST row cap, and past its page bound fails closed rather than answering short', async () => {
    const page = (n: number, offset: number) => Array.from({ length: n }, (_, i) => ({
      id: `bbbbbbbb-0000-4000-8000-${String(offset + i).padStart(12, '0')}`, label: `Job ${offset + i}`, status: 'paused', role_id: null,
    }));
    // One full page then a short one: every row, two reads.
    configure({ ashby_job_mappings: (range) => ok(range && range[0] === 0 ? page(1000, 0) : page(3, 1000)) });
    const twoPages = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(twoPages.status).toBe(200);
    expect(twoPages.body.jobs).toHaveLength(1003);
    expect(fromCalls).toHaveLength(2);

    // Every page full: the bound is hit, and the answer is an error.
    fromCalls.length = 0;
    configure({ ashby_job_mappings: (range) => ok(page(1000, range ? range[0] : 0)) });
    const bounded = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(bounded.status).toBeGreaterThanOrEqual(500);
    expect(fromCalls).toHaveLength(5);
  });

  it('is not read as GET /:id (declared before it)', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(fromCalls).not.toContain('candidates');
  });

  it('is not open to a shared viewer (not in the M039 allowlist)', () => {
    expect(isSharedViewerRoute('GET', '/api/candidates/ashby-jobs')).toBe(false);
    expect(SHARED_VIEWER_ROUTES.map((r) => r.path)).not.toContain('/api/candidates/ashby-jobs');
  });
});
