/**
 * GET /api/funnel/summary — the recruiter-facing twin of the admin funnel
 * summary, served from the SAME implementation at a lower privilege.
 *
 * This route had no route-level test at all. Its entire safety rests on two
 * lines in `routes/funnel.ts`, and neither was pinned:
 *
 *   requireRole('interviewer')   delete it and every authenticated VIEWER can
 *                                read screening metrics — the global middleware
 *                                is viewer-read-only, so it permits this GET,
 *                                and this gate is the only thing standing there.
 *                                Its admin twin has exactly this test.
 *
 *   omitTimings: true            delete it and per-day latency percentiles reach
 *                                every interviewer. Under a role filter the
 *                                rollup grain is unique per day, so on a day
 *                                that role saw one candidate those ARE that
 *                                individual's time-to-first-connect.
 *
 * Neither failure produces an error, a log line, or a visible change. The only
 * thing that can catch them is a test that asks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser, type TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink } from '../lib/audit.js';
import { env } from '../lib/env.js';
import { resetFunnelRefresherForTests } from '../lib/funnel/refresh.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';

function authDepsForUser(user: AuthUser): { getUser: TokenVerifier } {
  return { getUser: mockAuthGetUser(user, JWT) };
}
const admin = (): AuthUser => ({ id: 'user-admin-0000-0000-000000000001', email: 'a@e.com', aal: 'aal2', active: true, appRole: 'admin', orgId: 'org-1' });
const interviewer = (): AuthUser => ({ id: 'user-intv-0000-0000-000000000002', email: 'i@e.com', aal: 'aal2', active: true, appRole: 'interviewer', orgId: 'org-1' });
const viewer = (): AuthUser => ({ id: 'user-view-0000-0000-000000000003', email: 'v@e.com', aal: 'aal1', active: true, appRole: 'viewer', orgId: null });

/** Same shape as the admin suite's, including `.not` — see the note there. */
function chainable(value: unknown): any {
  const fn: any = () => chainable(value);
  fn.then = (resolve: (v: unknown) => unknown) => Promise.resolve(value).then(resolve);
  fn.catch = (reject: (e: unknown) => unknown) => Promise.resolve(value).catch(reject);
  for (const m of ['select', 'eq', 'gte', 'lte', 'not', 'order', 'limit', 'range', 'from']) fn[m] = () => chainable(value);
  return fn;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn(), auth: { getUser: vi.fn() }, storage: { from: vi.fn() } },
  RESUME_BUCKET: 'resumes_v2',
}));

let mockSupabase: { from: any; rpc: any };

/** One rollup row with the timing percentiles populated. */
const ROW = {
  cohort_day: '2026-09-16', role_id: 'r1',
  entered_parse: 4, parsed_ok: 4, needs_review: 0, parse_failed: 0,
  dialed: 3, connected: 2, consent_passed: 2, consent_dropped: 0, answered_ge1: 2,
  scored: 2, qualified: 1, on_hold: 0, disqualified: 1, human_review: 0,
  reached_reference_check: 0, attempts_total: 5, connects_total: 2, total_call_seconds: 300,
  hr_qualified: 0, hr_disqualified: 0, hr_awaiting: 2, hr_unknown: 0, candidates_total: 4,
  median_ttfc_sec: 12, p95_ttfc_sec: 30, refreshed_at: '2026-09-16T06:00:00Z',
};

beforeEach(async () => {
  setRateLimitStore(new MemoryRateLimitStore(1000));
  setAuditSink(() => {});
  const mod = await import('../lib/supabase.js');
  mockSupabase = mod.supabase as any;
  mockSupabase.from.mockReset();
  mockSupabase.rpc.mockReset();
  mockSupabase.from.mockReturnValue(chainable({ data: [ROW], error: null }));
});

afterEach(() => {
  vi.restoreAllMocks();
  // The route's refresher is a process singleton built from the env on first
  // use; forget it so no test inherits another's mode.
  resetFunnelRefresherForTests();
});

const app = (u: AuthUser) => createApp({ authDeps: authDepsForUser(u) });
const auth = (r: request.Test) => r.set('Authorization', `Bearer ${JWT}`);

describe('GET /api/funnel/summary', () => {
  it('refuses a viewer (403)', async () => {
    const res = await auth(request(app(viewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(403);
  });

  it('refuses an unauthenticated caller (401)', async () => {
    const res = await request(app(interviewer())).get('/api/funnel/summary');
    expect(res.status).toBe(401);
  });

  it('serves an interviewer', async () => {
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(200);
    expect(res.body.totals.dialed).toBe(3);
  });

  it('serves an admin too — this is not an interviewer-ONLY route', async () => {
    const res = await auth(request(app(admin())).get('/api/funnel/summary'));
    expect(res.status).toBe(200);
  });

  it('strips the per-day latency percentiles', async () => {
    // The one deliberate difference from the admin twin. With a role filter the
    // grain is one row per day, so on a single-candidate day these are one
    // person's call timings.
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(200);
    expect(res.body.series).toHaveLength(1);
    expect(res.body.series[0]).not.toHaveProperty('median_ttfc_sec');
    expect(res.body.series[0]).not.toHaveProperty('p95_ttfc_sec');
    // …while the counts a dashboard needs are still there, so a mutation that
    // returned an empty series would not pass this by accident.
    expect(res.body.series[0]).toMatchObject({ cohort_day: '2026-09-16', dialed: 3 });
  });

  it('the ADMIN twin still carries them — the two routes differ only here', async () => {
    const res = await auth(request(app(admin())).get('/api/admin/funnel/summary'));
    expect(res.status).toBe(200);
    expect(res.body.series[0]).toMatchObject({ median_ttfc_sec: 12, p95_ttfc_sec: 30 });
  });

  it('agrees with the admin route on every figure it reports', async () => {
    // The stated reason lib/funnel/summary.ts exists is that "the KPI card and
    // the admin page disagree" is a defect nobody reports and everybody stops
    // trusting the dashboard over. A shared module makes drift unlikely; this
    // makes it detected — the first divergence will be a field added to one
    // route's res.json wrapper.
    const mine = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    const theirs = await auth(request(app(admin())).get('/api/admin/funnel/summary'));

    expect(mine.body.totals).toEqual(theirs.body.totals);
    expect(mine.body.conversions).toEqual(theirs.body.conversions);
    expect(mine.body.range).toEqual(theirs.body.range);
    expect(mine.body.meta).toEqual(theirs.body.meta);

    const { median_ttfc_sec: _m, p95_ttfc_sec: _p, ...adminDay } = theirs.body.series[0];
    expect(mine.body.series[0]).toEqual(adminDay);
  });

  it('reports the meta facts the dashboard refuses to infer', async () => {
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.body.meta).toMatchObject({
      schema_current: true,
      refresh_window_days: expect.any(Number),
      hr_tracking_configured: expect.any(Boolean),
      rollup_freshness_known: expect.any(Boolean),
    });
  });

  it('rejects a non-uuid role filter (400)', async () => {
    const res = await auth(
      request(app(interviewer())).get('/api/funnel/summary?role_id=not-a-uuid'),
    );
    expect(res.status).toBe(400);
  });

  it('reads the job rollup for a job_id and says it applied that job (both routes)', async () => {
    const JOB = '0b9a2f4e-6c1d-4e8a-9f3b-2a7c5d8e1f60';
    const { role_id: _r, ...counters } = ROW;
    mockSupabase.from.mockReturnValue(chainable({ data: [{ ...counters, job_mapping_id: JOB }], error: null }));
    const mine = await auth(request(app(interviewer())).get(`/api/funnel/summary?job_id=${JOB}`));
    expect(mine.status).toBe(200);
    expect(mine.body.filters).toEqual({ role_id: null, job_id: JOB });
    expect(mine.body.totals.dialed).toBe(3);
    expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).toContain('funnel_stage_daily_job');
    expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).not.toContain('funnel_stage_daily');
    const theirs = await auth(request(app(admin())).get(`/api/admin/funnel/summary?job_id=${JOB}`));
    expect(theirs.status).toBe(200);
    expect(theirs.body.filters).toEqual({ role_id: null, job_id: JOB });
  });

  it('says no filter was applied when none was asked for, and the role when one was', async () => {
    const none = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(none.body.filters).toEqual({ role_id: null, job_id: null });
    const ROLE = '7d1e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d';
    const role = await auth(request(app(interviewer())).get(`/api/funnel/summary?role_id=${ROLE}`));
    expect(role.body.filters).toEqual({ role_id: ROLE, job_id: null });
    expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).not.toContain('funnel_stage_daily_job');
  });

  it('refuses role_id together with job_id (400, the validation shape) on both routes, reading nothing', async () => {
    const q = 'role_id=7d1e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d&job_id=0b9a2f4e-6c1d-4e8a-9f3b-2a7c5d8e1f60';
    const mine = await auth(request(app(interviewer())).get(`/api/funnel/summary?${q}`));
    expect(mine.status).toBe(400);
    expect(mine.body.error.type).toBe('validation_error');
    expect(mine.body.error.details).toContainEqual(expect.objectContaining({ field: 'job_id' }));
    const theirs = await auth(request(app(admin())).get(`/api/admin/funnel/summary?${q}`));
    expect(theirs.status).toBe(400);
    expect(theirs.body.error.type).toBe('validation_error');
    const tables = mockSupabase.from.mock.calls.map((c: unknown[]) => c[0]);
    expect(tables).not.toContain('funnel_stage_daily');
    expect(tables).not.toContain('funnel_stage_daily_job');
  });

  it('rejects a non-uuid job filter (400)', async () => {
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary?job_id=not-a-uuid'));
    expect(res.status).toBe(400);
  });

  it('rejects a malformed date (400)', async () => {
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary?from=16-09-2026'));
    expect(res.status).toBe(400);
  });

  it('turns a read failure into a sanitized 500, not a leaked driver error', async () => {
    mockSupabase.from.mockReturnValue(
      chainable({ data: null, error: { code: '42501', message: 'permission denied for relation funnel_stage_daily' } }),
    );
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('permission denied');
  });
});

// ── M045 S6: refresh on view and the one-request role breakdown ──────────────

describe('GET /api/funnel/summary — FUNNEL_ROLLUP_MODE (M045 S6)', () => {
  const saved = { mode: process.env.FUNNEL_ROLLUP_MODE, enabled: env.funnelObservabilityEnabled };
  afterEach(() => {
    if (saved.mode === undefined) delete process.env.FUNNEL_ROLLUP_MODE;
    else process.env.FUNNEL_ROLLUP_MODE = saved.mode;
    env.funnelObservabilityEnabled = saved.enabled;
  });

  it('default (unset): the read never calls a refresh, even with the runtime on', async () => {
    delete process.env.FUNNEL_ROLLUP_MODE;
    env.funnelObservabilityEnabled = true;
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(200);
    expect(mockSupabase.rpc).not.toHaveBeenCalled();
  });

  it('diff: ten simultaneous reads make ONE diff refresh, and every read is served', async () => {
    process.env.FUNNEL_ROLLUP_MODE = 'diff';
    env.funnelObservabilityEnabled = true;
    mockSupabase.rpc.mockResolvedValue({
      data: { status: 'ok', rows: 1, changed: 0, checked_at: '2026-12-11T10:00:05.000Z' },
      error: null,
    });
    const a = app(interviewer());
    const all = await Promise.all(
      Array.from({ length: 10 }, () => auth(request(a).get('/api/funnel/summary'))),
    );
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(mockSupabase.rpc).toHaveBeenCalledTimes(1);
    expect(mockSupabase.rpc).toHaveBeenCalledWith('refresh_funnel_rollup_diff', {
      p_window_days: env.funnelRollupWindowDays,
    });
    // The heartbeat read answered no row; the proof that the figures are
    // current is the pass's own time, so "last recalculated" is that.
    expect(all[0].body.meta).toMatchObject({
      rollup_refreshed_at: '2026-12-11T10:00:05.000Z',
      rollup_freshness_known: true,
    });
  });

  it('diff: a failing refresh still serves the stored figures', async () => {
    process.env.FUNNEL_ROLLUP_MODE = 'diff';
    env.funnelObservabilityEnabled = true;
    mockSupabase.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.status).toBe(200);
    expect(res.body.totals.dialed).toBe(3);
    expect(JSON.stringify(res.body)).not.toContain('permission denied');
  });

  it('diff: the admin twin refreshes on view too, and says when the figures were checked', async () => {
    process.env.FUNNEL_ROLLUP_MODE = 'diff';
    env.funnelObservabilityEnabled = true;
    mockSupabase.rpc.mockResolvedValue({
      data: { status: 'ok', rows: 1, changed: 0, checked_at: '2026-12-11T10:00:05.000Z' },
      error: null,
    });
    const res = await auth(request(app(admin())).get('/api/admin/funnel/summary'));
    expect(res.status).toBe(200);
    expect(mockSupabase.rpc).toHaveBeenCalledTimes(1);
    expect(mockSupabase.rpc).toHaveBeenCalledWith('refresh_funnel_rollup_diff', {
      p_window_days: env.funnelRollupWindowDays,
    });
    expect(res.body.meta).toMatchObject({
      rollup_refreshed_at: '2026-12-11T10:00:05.000Z',
      rollup_freshness_known: true,
    });
  });

  it('diff: when the refresh fails, the admin twin serves the stored figures with no newer time', async () => {
    process.env.FUNNEL_ROLLUP_MODE = 'diff';
    env.funnelObservabilityEnabled = true;
    mockSupabase.rpc.mockRejectedValue(new Error('permission denied'));
    const res = await auth(request(app(admin())).get('/api/admin/funnel/summary'));
    expect(res.status).toBe(200);
    expect(res.body.totals.dialed).toBe(3);
    expect(res.body.meta.rollup_refreshed_at).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('permission denied');
  });
});

describe('GET /api/funnel/summary?breakdown=role (M045 S6)', () => {
  const RA = '7d1e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d';
  const RB = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

  it('answers every role\'s totals in one request, each equal to its own role_id read', async () => {
    const rows = [
      { ...ROW, cohort_day: '2026-09-15', role_id: RA, dialed: 2, candidates_total: 3 },
      { ...ROW, cohort_day: '2026-09-16', role_id: RA, dialed: 1, candidates_total: 1 },
      { ...ROW, cohort_day: '2026-09-16', role_id: RB, dialed: 5, candidates_total: 6 },
      { ...ROW, cohort_day: '2026-09-16', role_id: null, dialed: 0, candidates_total: 0, parse_failed: 2 },
    ];
    mockSupabase.from.mockReturnValue(chainable({ data: rows, error: null }));
    // An admin: every role (and so for an interviewer, below).
    const res = await auth(request(app(admin())).get('/api/funnel/summary?breakdown=role'));
    expect(res.status).toBe(200);
    expect(res.body.by_role.map((e: { role_id: string | null }) => e.role_id)).toEqual(
      [RA, RB].sort().concat([null as unknown as string]),
    );
    const ra = res.body.by_role.find((e: { role_id: string | null }) => e.role_id === RA);
    expect(ra.totals).toMatchObject({ dialed: 3, candidates_total: 4 });
    const none = res.body.by_role.find((e: { role_id: string | null }) => e.role_id === null);
    expect(none.totals).toMatchObject({ parse_failed: 2, candidates_total: 0 });
    // The overall totals are unchanged by the breakdown.
    expect(res.body.totals.dialed).toBe(8);
    // Only role ids and counts: no series row carries a role.
    expect(res.body.series.every((d: { role_id: unknown }) => d.role_id === null)).toBe(true);

    // The same figures a role_id read gives for that role's rows.
    mockSupabase.from.mockReturnValue(chainable({ data: rows.filter((r) => r.role_id === RA), error: null }));
    const one = await auth(request(app(admin())).get(`/api/funnel/summary?role_id=${RA}`));
    expect(one.body.totals).toEqual(ra.totals);
    expect(one.body).not.toHaveProperty('by_role');
  });

  it('is absent unless asked for', async () => {
    const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
    expect(res.body).not.toHaveProperty('by_role');
  });

  it('refuses breakdown with job_id, and any other breakdown value (400)', async () => {
    const job = await auth(
      request(app(interviewer())).get('/api/funnel/summary?breakdown=role&job_id=0b9a2f4e-6c1d-4e8a-9f3b-2a7c5d8e1f60'),
    );
    expect(job.status).toBe(400);
    expect(job.body.error.details).toContainEqual(expect.objectContaining({ field: 'breakdown' }));
    const other = await auth(request(app(interviewer())).get('/api/funnel/summary?breakdown=job'));
    expect(other.status).toBe(400);
  });

  it('is interviewer-and-above like the summary itself', async () => {
    const res = await auth(request(app(viewer())).get('/api/funnel/summary?breakdown=role'));
    expect(res.status).toBe(403);
  });

  it('the admin twin still refuses the parameter (its query schema is unchanged)', async () => {
    const res = await auth(request(app(admin())).get('/api/admin/funnel/summary?breakdown=role'));
    expect(res.status).toBe(400);
  });

  describe('every role, like GET /api/roles (M056)', () => {
    const rows = [
      { ...ROW, role_id: RA, dialed: 2, candidates_total: 3 },
      { ...ROW, role_id: RB, dialed: 5, candidates_total: 6 },
      { ...ROW, role_id: null, dialed: 0, candidates_total: 0, parse_failed: 2 },
    ];
    let rolesFilters: unknown[][];
    beforeEach(() => {
      rolesFilters = [];
      mockSupabase.from.mockImplementation((table: string) => {
        if (table !== 'roles') return chainable({ data: rows, error: null });
        // The interviewer owns RA only: if the route still asked which roles they own, RB would be lost.
        const chain: any = {
          select: () => chain,
          eq: (...a: unknown[]) => { rolesFilters.push(a); return chain; },
          order: () => chain,
          range: () => chain,
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [{ id: RA }], error: null }).then(resolve),
        };
        return chain;
      });
    });

    it('an interviewer gets every role and the no-role bucket, as an admin does, and no ownership is read', async () => {
      const res = await auth(request(app(interviewer())).get('/api/funnel/summary?breakdown=role'));
      expect(res.status).toBe(200);
      expect(res.body.by_role.map((e: { role_id: string | null }) => e.role_id)).toEqual([RA, RB].sort().concat([null as unknown as string]));
      expect(rolesFilters).toEqual([]);
      expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).not.toContain('roles');
      const asAdmin = await auth(request(app(admin())).get('/api/funnel/summary?breakdown=role'));
      expect(res.body.by_role).toEqual(asAdmin.body.by_role);
      expect(res.body.totals).toMatchObject({ dialed: 7, candidates_total: 9, parse_failed: 2 });
    });

    it('an admin gets every role and reads no ownership', async () => {
      const res = await auth(request(app(admin())).get('/api/funnel/summary?breakdown=role'));
      expect(res.status).toBe(200);
      expect(res.body.by_role.map((e: { role_id: string | null }) => e.role_id)).toEqual([RA, RB].sort().concat([null as unknown as string]));
      expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).not.toContain('roles');
    });

    it('fails the read (sanitized 500) rather than answer a partial breakdown', async () => {
      mockSupabase.from.mockImplementation(() => chainable({ data: null, error: { message: 'permission denied' } }));
      const res = await auth(request(app(interviewer())).get('/api/funnel/summary?breakdown=role'));
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('permission denied');
    });

    it('a summary without the breakdown reads no ownership (unchanged)', async () => {
      const res = await auth(request(app(interviewer())).get('/api/funnel/summary'));
      expect(res.status).toBe(200);
      expect(mockSupabase.from.mock.calls.map((c: unknown[]) => c[0])).not.toContain('roles');
    });
  });
});
