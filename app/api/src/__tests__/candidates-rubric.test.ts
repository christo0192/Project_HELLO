/**
 * Rubric filter (0183): GET /api/candidates rows carry `rubric` for the SAME assessment the row's
 * recommendation comes from (the newest non-R1 one), and GET /api/candidates/ashby-jobs carries each
 * job's `rubric_metrics`. Supabase is mocked with a capturing chain plus `rpc`.
 *
 *   * the ratings are read for the latest assessment ids only (never an older revision or an R1 row);
 *   * a decision-use block gives `rubric: null`, like the recommendation;
 *   * a failed, refused or thrown read leaves the field off EVERY row and the list still answers 200;
 *   * an interviewer's list is every candidate's, with their ratings, like an admin's (M056);
 *   * the jobs read gives role jobs their role's metrics, a role-less job [], and nothing on failure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { loadAssessmentRubrics, parseRubric, RUBRIC_BATCH_SIZE } from '../lib/candidate-rubric.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = 'Bearer ' + JWT;
const admin: AuthUser = {
  id: 'user-admin-0000-0000-000000000001',
  email: 'admin@example.com',
  aal: 'aal2',
  active: true,
  appRole: 'admin',
  orgId: 'org-0000-0000-0000-000000000001',
};
const interviewer: AuthUser = { ...admin, id: 'user-int-0000-0000-000000000002', appRole: 'interviewer' };

const mockFrom = vi.fn();
const mockRpc = vi.fn();
const eqCalls: Array<{ table: string; column: unknown; value: unknown }> = [];

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (...a: unknown[]) => mockFrom(...a),
    rpc: (...a: unknown[]) => mockRpc(...a),
  },
  RESUME_BUCKET: 'resumes_v2',
}));

function chain(table: string, value: unknown): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'order', 'limit', 'single', 'maybeSingle', 'in', 'not', 'range'];
  for (const m of methods) c[m] = () => chain(table, value);
  c.eq = (column: unknown, v: unknown) => {
    eqCalls.push({ table, column, value: v });
    return chain(table, value);
  };
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(value).then(resolve);
  c.catch = (reject: (e: unknown) => unknown) => Promise.resolve(value).catch(reject);
  return c;
}

function configure(tables: Record<string, unknown>): void {
  mockFrom.mockImplementation((table: string) => chain(table, tables[table] ?? { data: null, error: null }));
}

const appFor = (user: AuthUser) => createApp({
  nodeEnv: 'test',
  webOrigin: 'http://localhost:5173',
  authDeps: { getUser: mockAuthGetUser(user, JWT) },
  auditSinkOverride: async () => {},
});
const ok = (data: unknown) => ({ data, error: null });

const ROLE_A = '0f830000-0000-4000-8000-00000000000a';
const ROLE_B = '0f830000-0000-4000-8000-00000000000b';

const candidate = (id: string, blocked = false) => ({
  id, name: id, email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null,
  status: 'screened', role_id: ROLE_A, created_at: '2026-02-01T00:00:00Z', decision_use_blocked_at: blocked ? '2026-03-01T00:00:00Z' : null,
});

const assessment = (id: string, candidateId: string, session: string, createdAt: string, rec = 'advance') => ({
  id, candidate_id: candidateId, session_id: session, overall_score: 70, recommendation: rec, created_at: createdAt,
});

/** A definition fingerprint (12 hex digits), built from a number so no long literal sits in the file. */
const def = (n: number) => n.toString(16).padStart(12, '0');
const RUBRIC_C1 = { role_id: ROLE_A, ratings: { communication: [4, def(1)], compensation_fit: [2, def(2)] } };
const RUBRIC_C2 = { role_id: ROLE_B, ratings: { communication: [1, def(3)], profile_relevance: [null, def(4)] } };

/** The rpc double: answers assessment_rubrics from a map of assessment id -> rubric. */
function rubricRpc(byId: Record<string, unknown>) {
  mockRpc.mockImplementation((fn: string, args: { p_assessment_ids?: string[] }) => {
    if (fn !== 'assessment_rubrics') return Promise.resolve({ data: null, error: { message: 'unexpected' } });
    const rows = (args.p_assessment_ids ?? []).filter((id) => id in byId).map((id) => ({ assessment_id: id, rubric: byId[id] }));
    return Promise.resolve({ data: rows, error: null });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  eqCalls.length = 0;
});

describe('GET /api/candidates: rubric', () => {
  it('carries the ratings of the same assessment the recommendation comes from', async () => {
    configure({
      candidates: ok([candidate('c1'), candidate('c2'), candidate('c3')]),
      assessments: ok([
        // c1: a newer R1 assessment (dropped), the latest phone one, and an older revision.
        assessment('as-r1', 'c1', 'r1-session', '2026-03-03T00:00:00Z', 'reject'),
        assessment('as-c1-new', 'c1', 's1', '2026-03-02T00:00:00Z'),
        assessment('as-c1-old', 'c1', 's0', '2026-03-01T00:00:00Z', 'hold'),
        assessment('as-c2', 'c2', 's2', '2026-03-01T00:00:00Z'),
        // c3: a latest assessment with no four-level scorecard (the function answers NULL).
        assessment('as-c3', 'c3', 's3', '2026-03-01T00:00:00Z'),
      ]),
      call_sessions: ok([{ id: 'r1-session' }]),
    });
    rubricRpc({ 'as-c1-new': RUBRIC_C1, 'as-c1-old': { role_id: ROLE_A, ratings: { communication: [1, def(1)] } }, 'as-c2': RUBRIC_C2, 'as-c3': null });
    const res = await request(appFor(admin)).get('/api/candidates').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    const byId: Record<string, Record<string, any>> = Object.fromEntries((res.body as Array<{ id: string }>).map((r) => [r.id, r]));
    expect(byId.c1).toMatchObject({ latest_recommendation: 'advance', rubric: RUBRIC_C1 });
    expect(byId.c2.rubric).toEqual(RUBRIC_C2);
    expect(byId.c3.rubric).toBeNull();
    // Only the latest phone assessment of each candidate is read: never the old revision or the R1 row.
    const asked = mockRpc.mock.calls.filter((c) => c[0] === 'assessment_rubrics').flatMap((c) => (c[1] as { p_assessment_ids: string[] }).p_assessment_ids);
    expect(asked.sort()).toEqual(['as-c1-new', 'as-c2', 'as-c3']);
    // The only other rpcs: the TA decision read (0198, by session), the Ashby positions (0207) and the lead lanes (0218), by candidate.
    expect(mockRpc.mock.calls.every((c) => ['assessment_rubrics', 'candidate_ta_decisions', 'candidate_ashby_positions', 'candidate_lead_lanes'].includes(c[0] as string))).toBe(true);
  });

  it('gives a blocked candidate no rubric, like its recommendation, and never reads its ratings', async () => {
    configure({
      candidates: ok([candidate('c1', true), candidate('c2')]),
      assessments: ok([
        assessment('as-c1', 'c1', 's1', '2026-03-01T00:00:00Z'),
        assessment('as-c2', 'c2', 's2', '2026-03-01T00:00:00Z'),
      ]),
      call_sessions: ok([]),
    });
    rubricRpc({ 'as-c1': RUBRIC_C1, 'as-c2': RUBRIC_C1 });
    const res = await request(appFor(admin)).get('/api/candidates').set('Authorization', AUTH);
    const byId: Record<string, Record<string, any>> = Object.fromEntries((res.body as Array<{ id: string }>).map((r) => [r.id, r]));
    expect(byId.c1.latest_recommendation).toBeNull();
    expect(byId.c1.rubric).toBeNull();
    expect(byId.c2.rubric).toEqual(RUBRIC_C1);
    const asked = mockRpc.mock.calls.filter((c) => c[0] === 'assessment_rubrics').flatMap((c) => (c[1] as { p_assessment_ids: string[] }).p_assessment_ids);
    expect(asked).toEqual(['as-c2']);
  });

  it('drops malformed ratings: unknown keys, no or bad definition; out-of-range and non-integer levels are null', async () => {
    configure({
      candidates: ok([candidate('c1')]),
      assessments: ok([assessment('as-c1', 'c1', 's1', '2026-03-01T00:00:00Z')]),
      call_sessions: ok([]),
    });
    rubricRpc({ 'as-c1': { role_id: ROLE_A, ratings: {
      communication: [5, def(1)], stability: [2.5, def(2)], 'Bad Key': [3, def(3)], ownership: [3, def(4)],
      role_motivation: [3, 'not-a-def'], problem_solving: 3, technical_depth: [3],
    } } });
    const res = await request(appFor(admin)).get('/api/candidates').set('Authorization', AUTH);
    expect(res.body[0].rubric).toEqual({ role_id: ROLE_A, ratings: { communication: [null, def(1)], stability: [null, def(2)], ownership: [3, def(4)] } });
  });

  for (const [label, failure] of [
    ['an error answer', () => Promise.resolve({ data: null, error: { message: 'function missing' } })],
    ['a rejected call', () => Promise.reject(new Error('network'))],
    ['a thrown call', () => { throw new Error('client fault'); }],
  ] as const) {
    it(`leaves the field off every row and still answers 200 on ${label}`, async () => {
      configure({
        candidates: ok([candidate('c1'), candidate('c2')]),
        assessments: ok([
          assessment('as-c1', 'c1', 's1', '2026-03-01T00:00:00Z'),
          assessment('as-c2', 'c2', 's2', '2026-03-01T00:00:00Z', 'hold'),
        ]),
        call_sessions: ok([]),
      });
      mockRpc.mockImplementation(failure);
      const res = await request(appFor(admin)).get('/api/candidates').set('Authorization', AUTH);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(2);
      for (const row of res.body) expect(row).not.toHaveProperty('rubric');
      expect(res.body.map((r: { latest_recommendation: string }) => r.latest_recommendation)).toEqual(['advance', 'hold']);
    });
  }

  it('reads an interviewer the ratings of every candidate, with no owner filter (M056)', async () => {
    configure({
      candidates: ok([candidate('c1')]),
      assessments: ok([assessment('as-c1', 'c1', 's1', '2026-03-01T00:00:00Z')]),
      call_sessions: ok([]),
    });
    rubricRpc({ 'as-c1': RUBRIC_C1 });
    const res = await request(appFor(interviewer)).get('/api/candidates').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(eqCalls.filter((c) => c.column === 'owner_id')).toEqual([]);
    expect(res.body[0].rubric).toEqual(RUBRIC_C1);
    const asked = mockRpc.mock.calls.filter((c) => c[0] === 'assessment_rubrics').flatMap((c) => (c[1] as { p_assessment_ids: string[] }).p_assessment_ids);
    expect(asked).toEqual(['as-c1']);
  });
});

describe('loadAssessmentRubrics', () => {
  it('reads in bounded batches and answers per assessment id', async () => {
    const ids = Array.from({ length: RUBRIC_BATCH_SIZE * 2 + 5 }, (_, i) => `as-${i}`);
    const client = {
      rpc: vi.fn((_fn: string, args: Record<string, unknown>) => {
        const chunk = args.p_assessment_ids as string[];
        return Promise.resolve({ data: chunk.map((id) => ({ assessment_id: id, rubric: RUBRIC_C1 })), error: null });
      }),
    };
    const got = await loadAssessmentRubrics(client, [...ids, ids[0]]);
    expect(got?.size).toBe(ids.length);
    // 1,005 ids: three calls of at most 500 (the database's own bound; one row per id).
    expect(client.rpc).toHaveBeenCalledTimes(3);
    for (const call of client.rpc.mock.calls) expect((call[1].p_assessment_ids as string[]).length).toBeLessThanOrEqual(RUBRIC_BATCH_SIZE);
  });

  it('is null when any batch fails, never a partial map', async () => {
    const ids = Array.from({ length: RUBRIC_BATCH_SIZE + 1 }, (_, i) => `as-${i}`);
    let n = 0;
    const client = {
      rpc: vi.fn(() => {
        n += 1;
        return Promise.resolve(n === 2 ? { data: null, error: { message: 'x' } } : { data: [], error: null });
      }),
    };
    expect(await loadAssessmentRubrics(client, ids)).toBeNull();
  });

  it('distrusts an answer with more rows than ids', async () => {
    const client = {
      rpc: vi.fn(() => Promise.resolve({ data: [{ assessment_id: 'a', rubric: RUBRIC_C1 }, { assessment_id: 'b', rubric: RUBRIC_C1 }], error: null })),
    };
    expect(await loadAssessmentRubrics(client, ['a'])).toBeNull();
  });

  it('asks nothing for no ids', async () => {
    const client = { rpc: vi.fn() };
    expect((await loadAssessmentRubrics(client, []))?.size).toBe(0);
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe('parseRubric', () => {
  it('keeps only the exact shape', () => {
    expect(parseRubric(null)).toBeNull();
    expect(parseRubric([])).toBeNull();
    expect(parseRubric({ ratings: {} })).toBeNull();
    expect(parseRubric({ role_id: ROLE_A })).toBeNull();
    expect(parseRubric({ role_id: ROLE_A, ratings: [] })).toBeNull();
    expect(parseRubric({ role_id: ROLE_A, ratings: {} })).toEqual({ role_id: ROLE_A, ratings: {} });
    expect(parseRubric({ role_id: ROLE_A, ratings: { communication: ['3', def(1)], stability: [0, def(2)], ownership: [4, def(3)] } }))
      .toEqual({ role_id: ROLE_A, ratings: { communication: [null, def(1)], stability: [null, def(2)], ownership: [4, def(3)] } });
  });
});

describe('GET /api/candidates/ashby-jobs: rubric_metrics', () => {
  const JOB_A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const JOB_A2 = 'aaaaaaaa-0000-4000-8000-000000000002';
  const JOB_B = 'aaaaaaaa-0000-4000-8000-000000000003';
  const JOB_MEET = 'aaaaaaaa-0000-4000-8000-000000000004';
  const MAPPINGS = [
    { id: JOB_A, label: 'Advisor India', status: 'enabled', role_id: ROLE_A },
    { id: JOB_A2, label: 'Advisor US', status: 'paused', role_id: ROLE_A },
    { id: JOB_B, label: 'Support', status: 'enabled', role_id: ROLE_B },
    { id: JOB_MEET, label: 'AI interview', status: 'enabled', role_id: null },
  ];
  const metric = (key: string, name: string, weight_bps: number, retired: boolean, n: number) =>
    ({ key, name, weight_bps, retired, def: def(n) });
  /** role_rubric_metrics answers ONE jsonb per call: role id -> its metrics. */
  const BY_ROLE: Record<string, unknown[]> = {
    [ROLE_A]: [
      metric('communication', 'Communication', 6000, false, 11),
      metric('compensation_fit', 'Compensation fit', 4000, false, 12),
      metric('stability', 'Stability', 3333, true, 13),
    ],
    [ROLE_B]: [
      metric('profile_relevance', 'Profile relevance', 7000, false, 21),
      metric('communication', 'Communication', 3000, false, 22),
    ],
  };
  const answerFor = (roleIds: string[]) => ok(Object.fromEntries(roleIds.filter((id) => id in BY_ROLE).map((id) => [id, BY_ROLE[id]])));

  it('gives each job its role\'s metrics with their definition, in order, and a role-less job none', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    mockRpc.mockImplementation((fn: string, args: { p_role_ids: string[] }) => Promise.resolve(
      fn === 'role_rubric_metrics' ? answerFor(args.p_role_ids) : { data: null, error: { message: 'x' } },
    ));
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    const byId: Record<string, Record<string, any>> = Object.fromEntries((res.body.jobs as Array<{ id: string }>).map((j) => [j.id, j]));
    const roleA = [
      { key: 'communication', name: 'Communication', weight_pct: 60, retired: false, def: def(11) },
      { key: 'compensation_fit', name: 'Compensation fit', weight_pct: 40, retired: false, def: def(12) },
      { key: 'stability', name: 'Stability', weight_pct: 33.33, retired: true, def: def(13) },
    ];
    expect(byId[JOB_A].rubric_metrics).toEqual(roleA);
    expect(byId[JOB_A2].rubric_metrics).toEqual(roleA);
    expect(byId[JOB_B].rubric_metrics.map((m: { key: string }) => m.key)).toEqual(['profile_relevance', 'communication']);
    expect(byId[JOB_MEET].rubric_metrics).toEqual([]);
    // One read, each role once.
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc.mock.calls[0][1]).toEqual({ p_role_ids: [ROLE_A, ROLE_B] });
    // Metric facts only: never an instruction or rubric text.
    expect(JSON.stringify(res.body)).not.toMatch(/instruction|rubric"/);
  });

  it('drops a metric without a recognisable definition, and treats a list answer as a failed read', async () => {
    configure({ ashby_job_mappings: ok([MAPPINGS[0]]) });
    mockRpc.mockImplementation(() => Promise.resolve(ok({ [ROLE_A]: [
      { key: 'communication', name: 'Communication', weight_bps: 6000, retired: false, def: 'nope' },
      metric('compensation_fit', 'Compensation fit', 4000, false, 12),
    ] })));
    let res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.body.jobs[0].rubric_metrics.map((m: { key: string }) => m.key)).toEqual(['compensation_fit']);
    // The old set-returning shape (rows) is not an answer this read trusts.
    mockRpc.mockImplementation(() => Promise.resolve(ok([{ role_id: ROLE_A, metric_key: 'communication' }])));
    res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.body.jobs[0]).not.toHaveProperty('rubric_metrics');
  });

  it('leaves rubric_metrics off every job when the read fails, and still lists the jobs', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    mockRpc.mockImplementation(() => Promise.resolve({ data: null, error: { message: 'down' } }));
    const res = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(4);
    for (const job of res.body.jobs) expect(job).not.toHaveProperty('rubric_metrics');
  });

  it('reads an interviewer the roles of every job, with no owner filter (M056)', async () => {
    configure({ ashby_job_mappings: ok(MAPPINGS) });
    mockRpc.mockImplementation((_fn: string, args: { p_role_ids: string[] }) => Promise.resolve(answerFor(args.p_role_ids)));
    const res = await request(appFor(interviewer)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.status).toBe(200);
    expect(eqCalls.filter((c) => c.column === 'owner_id')).toEqual([]);
    expect(mockRpc.mock.calls[0][1]).toEqual({ p_role_ids: [ROLE_A, ROLE_B] });
    expect(res.body.jobs).toHaveLength(4);
    const asAdmin = await request(appFor(admin)).get('/api/candidates/ashby-jobs').set('Authorization', AUTH);
    expect(res.body).toEqual(asAdmin.body);
  });
});
