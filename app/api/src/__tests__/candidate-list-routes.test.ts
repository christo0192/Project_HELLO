/**
 * M045 S10: the server-side list routes over HTTP (routes/candidate-list.ts, routes/dashboard.ts,
 * the R1 walk in routes/r1.ts, /api/me and the notifications join): the switch and the readiness
 * guard, the principal's scope and redactions as the SQL is asked for them, the second redaction of
 * every row, search text only in POST bodies, unsupported filters (422), validation (400, never 503),
 * a missing function (404), the shared read repair, no audit row, and the shared viewer kept out.
 *
 * What the SQL answers for a query is proven against the page's own functions in Postgres
 * (candidate-list-server-parity.test.ts renders candidate_list_reads_assert.sql); here the database
 * is the in-memory PostgREST double, its rpc stubbed.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { scaleDb as engine } from './support/scale-db.js';
import { isSharedViewerRoute } from '../lib/shared-viewer-routes.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import {
  candidateListReady,
  candidateListRepairsStarted,
  createCandidateListReader,
  LIST_ROW_KEYS,
  resetCandidateListReadiness,
  resetCandidateListRepairs,
  shapeListRow,
} from '../lib/candidate-list-read.js';
import { NO_CANDIDATE_FILTERS } from '../lib/candidate-list-query.js';
import { resetTaPriorityDbReady } from '../lib/ta-priority/rpc.js';
import { loadCandidateFactsConfig } from '../lib/candidate-facts/config.js';
import type { PassOutcome } from '../lib/candidate-facts/refresher.js';
import type { CandidateFactsStore } from '../lib/candidate-facts/store.js';
import { parseYamlDocument, validateSchema, type YMap } from './support/openapi-schema.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const user = (appRole: AuthUser['appRole'], id: string): AuthUser => ({
  id, email: `${appRole}@example.com`, aal: 'aal2', active: true, appRole, orgId: null,
});
const ADMIN = user('admin', '0a000000-0000-4000-8000-0000000000aa');
const VIEWER = user('viewer', '0a000000-0000-4000-8000-0000000000bb');
const INTERVIEWER = user('interviewer', '0a000000-0000-4000-8000-000000000001');
const C1 = '0d000000-0000-4000-8000-000000000001';
const C2 = '0d000000-0000-4000-8000-000000000002';

let audits: unknown[] = [];
let calls: Array<{ name: string; args: Record<string, unknown> }> = [];
let ready: unknown = { other_version: false, missing: false };

function appFor(u: AuthUser) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(u, JWT) },
    auditSinkOverride: async (event: unknown) => { audits.push(event); },
  });
}

const get = (u: AuthUser, path: string) => request(appFor(u)).get(path).set('Authorization', `Bearer ${JWT}`).timeout(5000);
const post = (u: AuthUser, path: string, body: unknown) =>
  request(appFor(u)).post(path).set('Authorization', `Bearer ${JWT}`).send(body as object).timeout(5000);

/** A row as the SQL answers it (jsonb: keys in any order), carrying fields a role must not get. */
function sqlRow(id: string): Record<string, unknown> {
  return {
    reviewed_by: null, reviewed_at: null, review_state: 'not_reviewed', last_dialed_at: null,
    phone_state_reason: 'no_answer_budget_exhausted', phone_state: 'abandoned_no_answer', dial_count: 3,
    ashby_job_id: null, ashby_job_status: null, intake_type: 'resume_parsing', resume_review: 'ready',
    latest_score: 82, latest_recommendation: 'advance', created_at: '2026-11-20T16:41:00+00:00',
    role_id: null, status: 'queued', experience_years: 3, skills: ['sales'], phone_valid: true,
    phone_e164: '+910000000001', email: 'made.up.1@example.test', name: 'Made Up 1', id,
  };
}

const PAGE = {
  rows: [sqlRow(C1)], has_more: false, total: 1, total_capped: false, capped: false, anchor_missing: false,
  facts_as_of: '2026-12-11T00:00:00+00:00', pending_refresh: 0, repair_claimable: false,
};

function answer(name: string): unknown {
  switch (name) {
    case 'candidate_list_readiness': return ready;
    case 'candidate_list_page': return PAGE;
    case 'candidate_list_facets': return {
      total: 27, status: { queued: 10 }, recommendation: { advance: 3 }, resume_review: { ready: 3 }, intake_type: {},
      assessed_total: 5, assessed: 5, job_state: { all: 27, active: 10, paused: 1 }, review: { all: 27, not_reviewed: 3, reviewed: 2 },
      visible: 27, arriving: { count: 2, oldest_created_at: '2026-11-20T17:13:00+00:00' }, phone_progress_unknown: true,
      phone_searchable: true, search_capped: false, facts_as_of: '2026-12-11T00:00:00+00:00', pending_refresh: 0, repair_claimable: false,
    };
    case 'candidate_list_review_next': return { next_id: C2, others_not_reviewed: 2, current_open: true, search_capped: false, facts_as_of: 'x', pending_refresh: 0, repair_claimable: false };
    case 'candidate_list_pick': return { candidates: [{
      id: C1, name: 'Made Up 1', role_id: null, status_key: 'queued', status: 'queued', phone_state: 'awaiting_retry',
      phone_state_reason: 'no_answer', dial_count: 2,
    }] };
    case 'candidate_dashboard_summary': return {
      total: 27, arriving: 2, status: { queued: 10 }, recommendation_distribution: { advance: 3, hold: 2, reject: 0 },
      assessed_count: 3, score_sum: 191.5, recent: [sqlRow(C1)], facts_as_of: 'x', pending_refresh: 0, repair_claimable: false,
      added_per_day: Array.from({ length: 14 }, (_, i) => ({ day: `2026-12-${String(i + 1).padStart(2, '0')}`, count: i === 13 ? 4 : 0 })),
      phone_progress_unknown: true,
    };
    default: return null;
  }
}

beforeEach(() => {
  engine.reset();
  audits = [];
  calls = [];
  ready = { other_version: false, missing: false };
  resetCandidateListReadiness();
  resetCandidateListRepairs();
  resetTaPriorityDbReady();
  // The rate buckets are per process: a fresh store per test, so the file's request count never trips them.
  setRateLimitStore(new MemoryRateLimitStore());
  vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  engine.rpc = (name, args) => {
    calls.push({ name, args: args as Record<string, unknown> });
    return { data: answer(name), error: null };
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const listCalls = () => calls.filter((c) => c.name !== 'candidate_list_readiness');

const GET_ROUTES = [
  '/api/candidates/page',
  '/api/candidates/facets',
  `/api/candidates/review-next?current=${C1}`,
  '/api/dashboard/summary',
  `/api/interview-rounds/review-next?current=${C1}`,
];
const POST_ROUTES: Array<[string, unknown]> = [
  ['/api/candidates/page', { q: 'made' }],
  ['/api/candidates/facets', { q: 'made' }],
  ['/api/candidates/review-next', { q: 'made', current: C1 }],
  ['/api/candidates/pick', { q: 'made' }],
];

describe('the switch and the readiness guard', () => {
  for (const mode of ['', 'legacy', 'shadow', 'Server-ish']) {
    it(`"${mode}": every new route answers 404 and calls nothing; /api/me says nothing`, async () => {
      vi.stubEnv('CANDIDATE_LIST_MODE', mode);
      for (const path of GET_ROUTES) {
        const res = await get(ADMIN, path);
        expect(res.status, path).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
      }
      for (const [path, body] of POST_ROUTES) {
        expect((await post(ADMIN, path, body)).status, path).toBe(404);
      }
      expect(calls).toEqual([]);
      const me = await get(ADMIN, '/api/me');
      expect(me.status).toBe(200);
      expect('serverCandidateList' in me.body).toBe(false);
    });
  }

  it('server and ready: /api/me says so, for every staff role', async () => {
    for (const u of [ADMIN, INTERVIEWER, VIEWER]) {
      const me = await get(u, '/api/me');
      expect(me.body.serverCandidateList).toBe(true);
    }
  });

  for (const [label, answerOf] of [
    ['facts of another version', () => ({ data: { other_version: true, missing: false }, error: null })],
    ['a candidate without facts', () => ({ data: { other_version: false, missing: true }, error: null })],
    ['a failed check', () => ({ data: null, error: { message: 'x', code: 'XX000' } })],
    ['the function missing (0191 not applied)', () => ({ data: null, error: { message: 'x', code: 'PGRST202' } })],
  ] as const) {
    it(`server but not ready (${label}): legacy, routes 404, /api/me says nothing`, async () => {
      engine.rpc = (name, args) => {
        calls.push({ name, args: args as Record<string, unknown> });
        return name === 'candidate_list_readiness' ? answerOf() : { data: answer(name), error: null };
      };
      for (const path of GET_ROUTES) expect((await get(ADMIN, path)).status, path).toBe(404);
      expect((await post(ADMIN, '/api/candidates/page', { q: 'made' })).status).toBe(404);
      expect('serverCandidateList' in (await get(ADMIN, '/api/me')).body).toBe(false);
      expect(listCalls()).toEqual([]);
    });
  }

  it('the readiness check runs at most once a minute per process (a failure is kept 15 s)', async () => {
    let t = 1_000;
    const rpc = vi.fn(async () => ({ data: { other_version: false, missing: false }, error: null }));
    resetCandidateListReadiness();
    expect(await candidateListReady({ rpc }, { now: () => t, version: () => 3 })).toBe(true);
    t += 59_000;
    expect(await candidateListReady({ rpc }, { now: () => t, version: () => 3 })).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(1);
    t += 2_000;
    await candidateListReady({ rpc }, { now: () => t, version: () => 3 });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith('candidate_list_readiness', { p_version: 3 });
    const failing = vi.fn(async () => ({ data: null, error: { code: 'XX000' } }));
    resetCandidateListReadiness();
    expect(await candidateListReady({ rpc: failing }, { now: () => t })).toBe(false);
    t += 16_000;
    await candidateListReady({ rpc: failing }, { now: () => t });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('a list function missing although the check passed answers 404, so the web falls back', async () => {
    engine.rpc = (name) => (name === 'candidate_list_readiness'
      ? { data: ready, error: null }
      : { data: null, error: { message: 'x', code: 'PGRST202' } });
    expect((await get(ADMIN, '/api/candidates/page')).status).toBe(404);
    expect((await post(ADMIN, '/api/candidates/facets', { q: 'made' })).status).toBe(404);
    expect((await get(ADMIN, '/api/dashboard/summary')).status).toBe(404);
  });

  it('the legacy list and summary are untouched in server mode (they call no read model function)', async () => {
    engine.tables.candidates = [];
    expect((await get(ADMIN, '/api/candidates')).status).toBe(200);
    expect((await get(ADMIN, '/api/candidates/summary')).status).toBe(200);
    expect(calls.map((c) => c.name).filter((n) => n.startsWith('candidate_list_') || n.startsWith('candidate_dashboard'))).toEqual([]);
  });
});

describe('GET and POST /api/candidates/page', () => {
  it('as an admin, POST with search text: one call, the query from the body, the terms unfolded', async () => {
    const res = await post(ADMIN, '/api/candidates/page', {
      status: 'queued,bogus', q: 'Made Up', sort: 'score', dir: 'asc', size: 25, page: 3,
    });
    expect(res.status).toBe(200);
    expect(listCalls().map((c) => c.name)).toEqual(['candidate_list_page']);
    const args = listCalls()[0]!.args;
    expect(args).toMatchObject({ p_limit: 25, p_offset: 50, p_after: null, p_before: null });
    expect(args.p_query).toMatchObject({
      owner_id: null, staff: true, with_phone: true, statuses: ['queued'], terms: ['Made', 'Up'], order: 'score_asc',
    });
    expect(res.body).toMatchObject({ page: 3, size: 25, total: 1, page_limit: 80, capped: false, pending_refresh: 0 });
    expect('repair_claimable' in res.body).toBe(false);
    // ta_priority (0244) is on-or-none behind TA_PRIORITY_ENABLED (off here).
    expect(Object.keys(res.body.rows[0])).toEqual(LIST_ROW_KEYS.filter((k) => k !== 'ta_priority'));
    expect(res.body.rows[0].phone_e164).toBe('+910000000001');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('a GET carrying search text is a 400 that says to POST; a GET without it is answered', async () => {
    const res = await get(ADMIN, '/api/candidates/page?q=Made');
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('validation_error');
    expect(JSON.stringify(res.body)).toContain('POST');
    expect((await get(ADMIN, '/api/candidates/page?q=%20%20&status=new')).status).toBe(200);
    expect(listCalls()).toHaveLength(1);
  });

  it('as an interviewer: every candidate, the phone number and the search by it, as an admin (M056)', async () => {
    const res = await post(INTERVIEWER, '/api/candidates/page', { q: '+91 00000 00025' });
    expect(listCalls()[0]!.args.p_query).toMatchObject({
      owner_id: null, staff: true, with_phone: true, whole_phone: '910000000025', phone_terms: [null, '00000', '00025'],
    });
    expect(res.body.rows[0].phone_e164).toBe('+910000000001');
    expect(res.body.rows[0].phone_state_reason).toBe('no_answer_budget_exhausted');
  });

  it('as a viewer (a POST is a read a viewer may make): no phone number, no phone reason, no phone search', async () => {
    const res = await post(VIEWER, '/api/candidates/page', { q: '+91 00000 00025' });
    expect(res.status).toBe(200);
    expect(listCalls()[0]!.args.p_query).toMatchObject({
      owner_id: null, staff: false, with_phone: false, whole_phone: null, phone_terms: [null, null, null],
    });
    expect(res.body.rows[0].phone_e164).toBeNull();
    expect(res.body.rows[0].phone_state_reason).toBeNull();
  });

  it('keyset: after a candidate, no offset, no page number', async () => {
    const res = await get(ADMIN, `/api/candidates/page?after=${C1.toUpperCase()}&page=7`);
    expect(res.status).toBe(200);
    expect(listCalls()[0]!.args).toMatchObject({ p_offset: 0, p_after: C1, p_before: null });
    expect(res.body.page).toBeNull();
  });

  it('a page number past row 2,000 answers capped without reading anything', async () => {
    for (const path of ['/api/candidates/page?page=201', '/api/candidates/page?page=99999999999999999999&size=50']) {
      const res = await get(ADMIN, path);
      expect(res.status, path).toBe(200);
      expect(res.body).toMatchObject({ rows: [], capped: true, total: null, has_more: false });
    }
    expect(listCalls()).toEqual([]);
  });

  it('bad input is a 400, never a 503', async () => {
    for (const path of [
      '/api/candidates/page?status=queued&status=new',
      '/api/candidates/page?role=not-a-role',
      `/api/candidates/page?after=${C1}&before=${C2}`,
      '/api/candidates/page?after=nope',
      '/api/candidates/page?status=new%00',
    ]) {
      expect((await get(ADMIN, path)).status, path).toBe(400);
    }
    for (const body of [
      { q: '1'.repeat(65) },
      { q: `made ${'9'.repeat(70)}` },
      { q: 'made\u0000' },
      [1, 2],
      { page: { x: 1 } },
    ]) {
      expect((await post(ADMIN, '/api/candidates/page', body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect(listCalls()).toEqual([]);
    engine.rpc = (name) => (name === 'candidate_list_readiness'
      ? { data: ready, error: null }
      : { data: null, error: { message: 'x', code: '22023' } });
    expect((await post(ADMIN, '/api/candidates/page', { q: 'made' })).status).toBe(400);
  });

  it('a database error is a 503, never an empty list', async () => {
    engine.rpc = (name) => (name === 'candidate_list_readiness'
      ? { data: ready, error: null }
      : { data: null, error: { message: 'boom', code: 'XX000' } });
    const res = await get(ADMIN, '/api/candidates/page');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });
});

describe('a filter the server does not understand is never ignored (422)', () => {
  it('any unknown key, on page, facets and review-next, by GET and by POST', async () => {
    for (const path of [
      '/api/candidates/page?tags=comm',
      '/api/candidates/facets?zz=1&rubric=communication:3',
      `/api/candidates/review-next?current=${C1}&tags=x`,
      '/api/candidates/page?status=new&zz=1',
    ]) {
      const res = await get(ADMIN, path);
      expect(res.status, path).toBe(422);
      expect(res.body.error).toBe('unsupported_filter');
    }
    const res = await post(ADMIN, '/api/candidates/facets', { q: 'made', rubric: 'communication:3', tags: 'x' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['tags'] });
    expect((await post(ADMIN, '/api/candidates/review-next', { current: C1, zz: 'x' })).status).toBe(422);
    expect(listCalls()).toEqual([]);
  });

  it('the route keys are understood where they belong only', async () => {
    expect((await get(ADMIN, `/api/candidates/facets?after=${C1}`)).status).toBe(422);
    expect((await get(ADMIN, `/api/candidates/page?current=${C1}`)).status).toBe(422);
  });
});

describe('the rubric filter (0194)', () => {
  it('is read as the page reads it, by GET and POST, on page, facets and review-next', async () => {
    const want = [{ key: 'communication', levels: [3, 4] }, { key: 'compensation_fit', levels: [2] }];
    const raw = 'communication:4.3;compensation_fit:2;communication:1;Bad:2;closing:5;;x:1';
    for (const call of [
      () => get(ADMIN, `/api/candidates/page?rubric=${encodeURIComponent(raw)}`),
      () => post(ADMIN, '/api/candidates/page', { rubric: raw, q: 'made' }),
      () => get(VIEWER, `/api/candidates/facets?rubric=${encodeURIComponent(raw)}`),
      () => post(INTERVIEWER, '/api/candidates/facets', { rubric: raw }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&rubric=${encodeURIComponent(raw)}`),
      () => post(ADMIN, '/api/candidates/review-next', { current: C1, rubric: raw }),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ rubric: want });
    }
  });

  it('no ticks is an empty list; a malformed value drops, never refuses; an over-long value is a 400', async () => {
    await get(ADMIN, '/api/candidates/page');
    expect(listCalls()[0]!.args.p_query).toMatchObject({ rubric: [] });
    calls = [];
    expect((await get(ADMIN, '/api/candidates/page?rubric=%3B%3A%3A9')).status).toBe(200);
    expect(listCalls()[0]!.args.p_query).toMatchObject({ rubric: [] });
    expect((await get(ADMIN, `/api/candidates/page?rubric=${'a'.repeat(2049)}`)).status).toBe(400);
  });

  it('rubric_group (facets only): 0 asks the SQL to skip the group, 1 or absent to compute it', async () => {
    for (const [call, want] of [
      [() => get(VIEWER, '/api/candidates/facets'), true],
      [() => get(VIEWER, '/api/candidates/facets?rubric_group=1'), true],
      [() => get(VIEWER, '/api/candidates/facets?rubric_group=0&rubric=communication:3'), false],
      [() => post(ADMIN, '/api/candidates/facets', { rubric_group: 0, q: 'made' }), false],
      [() => post(ADMIN, '/api/candidates/facets', { rubric_group: '1' }), true],
    ] as const) {
      calls = [];
      expect((await call()).status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ rubric_group: want });
    }
    calls = [];
    expect((await get(VIEWER, '/api/candidates/facets?rubric_group=2')).status).toBe(400);
    expect((await post(ADMIN, '/api/candidates/facets', { rubric_group: true })).status).toBe(400);
    // Not a key of the page or the walk: there it is a filter the server does not know.
    expect((await get(ADMIN, '/api/candidates/page?rubric_group=0')).status).toBe(422);
    expect((await get(ADMIN, `/api/candidates/review-next?current=${C1}&rubric_group=0`)).status).toBe(422);
    expect(listCalls()).toEqual([]);
    // The skipped answer passes through as the SQL gives it.
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
      return name === 'candidate_list_facets'
        ? { data: { ...out.data, rubric: { role_id: '0b000000-0000-4000-8000-000000000001', skipped: true } }, error: null } : out;
    };
    expect((await get(VIEWER, '/api/candidates/facets?rubric_group=0')).body.rubric)
      .toEqual({ role_id: '0b000000-0000-4000-8000-000000000001', skipped: true });
  });

  it('facets answer the Rubric group as the SQL counts it, or null', async () => {
    const group = {
      role_id: '0b000000-0000-4000-8000-000000000001', rated_total: 5, earlier_version: 1,
      metrics: [{ key: 'communication', counts: [1, 0, 2, 1] }, { key: 'stability', counts: [0, 0, 0, 0] }],
    };
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
      return name === 'candidate_list_facets' ? { data: { ...out.data, rubric: group }, error: null } : out;
    };
    expect((await get(VIEWER, '/api/candidates/facets?job=0c000000-0000-4000-8000-000000000001')).body.rubric).toEqual(group);
    engine.rpc = base;
    const res = await get(VIEWER, '/api/candidates/facets');
    expect('rubric' in res.body).toBe(true);
    expect(res.body.rubric).toBeNull();
  });
});

describe('the TA decision filter and field (0198)', () => {
  const TA_GROUP = {
    advance: { accepted: 2, rejected: 1, pending: 3, untracked: 1 },
    hold: { accepted: 0, rejected: 4, pending: 1, untracked: 0 },
    reject: { accepted: 0, rejected: 0, pending: 0, untracked: 0 },
  };
  const withTa = () => {
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
      const d = out.data;
      if (d && Array.isArray(d.rows)) {
        return { data: { ...d, rows: [{ ...sqlRow(C1), ta_decision: 'pending' }, { ...sqlRow(C2), ta_decision: 'archived' }] }, error: null };
      }
      if (name === 'candidate_list_facets') return { data: { ...d, ta_decision: TA_GROUP }, error: null };
      return out;
    };
  };

  it('is read as the page reads it, by GET and POST, on page, facets and review-next', async () => {
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?ta=pending,bogus,accepted'),
      () => post(ADMIN, '/api/candidates/page', { ta: 'pending,accepted', q: 'made' }),
      () => get(VIEWER, '/api/candidates/facets?ta=accepted,pending'),
      () => post(INTERVIEWER, '/api/candidates/facets', { ta: 'pending,accepted' }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&ta=accepted,pending`),
      () => post(ADMIN, '/api/candidates/review-next', { current: C1, ta: 'accepted,pending' }),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ ta: ['accepted', 'pending'] });
    }
    calls = [];
    await get(ADMIN, '/api/candidates/page');
    expect(listCalls()[0]!.args.p_query).toMatchObject({ ta: [] });
    expect((await get(ADMIN, `/api/candidates/page?ta=${'a'.repeat(65)}`)).status).toBe(400);
  });

  it('every row carries ta_decision (a value outside the three is null) and the facets carry the TA group', async () => {
    withTa();
    for (const rows of [
      (await get(ADMIN, '/api/candidates/page')).body.rows,
      (await get(VIEWER, '/api/candidates/page')).body.rows,
      (await get(ADMIN, '/api/dashboard/summary')).body.recent,
    ] as Record<string, unknown>[][]) {
      expect(rows.map((r) => r.ta_decision)).toEqual(rows.length === 2 ? ['pending', null] : [null]);
    }
    expect((await get(VIEWER, '/api/candidates/facets')).body.ta_decision).toEqual(TA_GROUP);
  });

  it('switched off: `ta` is answered 422 unsupported_filter, and neither the rows nor the facets carry the key', async () => {
    vi.stubEnv('CANDIDATE_TA_DECISION', 'off');
    withTa();
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?ta=pending'),
      () => post(ADMIN, '/api/candidates/facets', { ta: 'pending', q: 'made' }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&ta=pending`),
    ]) {
      const res = await call();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['ta'] });
    }
    expect(listCalls()).toEqual([]);
    const rows = (await get(ADMIN, '/api/candidates/page')).body.rows as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(Object.prototype.hasOwnProperty.call(row, 'ta_decision')).toBe(false);
    const recent = (await get(ADMIN, '/api/dashboard/summary')).body.recent as Record<string, unknown>[];
    for (const row of recent) expect(Object.prototype.hasOwnProperty.call(row, 'ta_decision')).toBe(false);
    expect('ta_decision' in (await get(VIEWER, '/api/candidates/facets')).body).toBe(false);
  });
});

describe('the review priority filter and field (0244, M058)', () => {
  /** The rows the SQL answers after 0244: every row carries ta_priority (null unless pending and banded). */
  const withPriority = (bandsAnswer: { data: unknown; error: unknown } = { data: [], error: null }) => {
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      if (name === 'candidate_ta_priority_bands') {
        calls.push({ name, args: args as Record<string, unknown> });
        return bandsAnswer as never;
      }
      const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
      const d = out.data;
      if (d && Array.isArray(d.rows)) {
        return { data: { ...d, rows: [
          { ...sqlRow(C1), ta_decision: 'pending', ta_priority: 'high' },
          { ...sqlRow(C2), ta_decision: 'accepted', ta_priority: 'low' },
        ] }, error: null };
      }
      if (d && Array.isArray(d.recent)) return { data: { ...d, recent: [{ ...sqlRow(C1), ta_decision: 'pending', ta_priority: 'urgent' }] }, error: null };
      return out;
    };
  };
  const priorityCalls = () => calls.filter((c) => c.name !== 'candidate_list_readiness' && c.name !== 'candidate_ta_priority_bands');

  it('is read as the page reads it, by GET and POST, on page, facets and review-next; the SQL key only when set', async () => {
    vi.stubEnv('TA_PRIORITY_ENABLED', 'on');
    withPriority();
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?priority=low,bogus,high'),
      () => post(ADMIN, '/api/candidates/page', { priority: 'high,low', q: 'made' }),
      () => get(VIEWER, '/api/candidates/facets?priority=low,high'),
      () => post(INTERVIEWER, '/api/candidates/facets', { priority: 'low,high' }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&priority=high,low`),
      () => post(ADMIN, '/api/candidates/review-next', { current: C1, priority: 'low,high,low' }),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(priorityCalls()[0]!.args.p_query).toMatchObject({ ta_priority: ['high', 'low'] });
    }
    for (const path of ['/api/candidates/page', '/api/candidates/page?priority=bogus', '/api/candidates/page?priority=']) {
      calls = [];
      expect((await get(ADMIN, path)).status).toBe(200);
      expect('ta_priority' in (priorityCalls()[0]!.args.p_query as Record<string, unknown>), path).toBe(false);
    }
    expect((await get(ADMIN, `/api/candidates/page?priority=${'a'.repeat(33)}`)).status).toBe(400);
  });

  it('every row carries ta_priority while on: the band beside TA pending only, a value outside the three is null', async () => {
    vi.stubEnv('TA_PRIORITY_ENABLED', 'on');
    withPriority();
    for (const u of [ADMIN, VIEWER, INTERVIEWER]) {
      const rows = (await get(u, '/api/candidates/page')).body.rows as Record<string, unknown>[];
      expect(rows.map((r) => r.ta_priority)).toEqual(['high', null]);
    }
    const recent = (await get(ADMIN, '/api/dashboard/summary')).body.recent as Record<string, unknown>[];
    expect(recent.map((r) => r.ta_priority)).toEqual([null]);
    expect(Object.keys(shapeListRow({ ...sqlRow(C1), ta_decision: 'pending', ta_priority: 'medium' }, 'admin'))).toEqual([...LIST_ROW_KEYS]);
  });

  it('switched off (the default, or the TA decision off): `priority` is 422 naming it, nothing is called, no row carries the key', async () => {
    for (const env of [{}, { TA_PRIORITY_ENABLED: 'off' }, { TA_PRIORITY_ENABLED: 'yes' }, { TA_PRIORITY_ENABLED: 'on', CANDIDATE_TA_DECISION: 'off' }] as Array<Record<string, string>>) {
      vi.unstubAllEnvs();
      vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
      for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
      engine.rpc = (name, args) => {
        calls.push({ name, args: args as Record<string, unknown> });
        return { data: answer(name), error: null };
      };
      withPriority();
      calls = [];
      for (const call of [
        () => get(ADMIN, '/api/candidates/page?priority=high'),
        () => post(ADMIN, '/api/candidates/facets', { priority: 'high', q: 'made' }),
        () => get(ADMIN, `/api/candidates/review-next?current=${C1}&priority=high`),
      ]) {
        const res = await call();
        expect(res.status, JSON.stringify(env)).toBe(422);
        expect(res.body.error).toBe('unsupported_filter');
        expect(res.body.keys).toContain('priority');
      }
      expect(priorityCalls(), JSON.stringify(env)).toEqual([]);
      expect(calls.filter((c) => c.name === 'candidate_ta_priority_bands')).toEqual([]);
      const rows = (await get(ADMIN, '/api/candidates/page')).body.rows as Record<string, unknown>[];
      for (const row of rows) expect(Object.prototype.hasOwnProperty.call(row, 'ta_priority')).toBe(false);
    }
  });

  it('a database before 0244: the filter is 422 naming priority before any list read (never a wider list); no filter, no probe', async () => {
    vi.stubEnv('TA_PRIORITY_ENABLED', 'on');
    withPriority({ data: null, error: { code: 'PGRST202', message: 'not there' } });
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?priority=high'),
      () => post(ADMIN, '/api/candidates/facets', { priority: 'medium' }),
      () => post(ADMIN, '/api/candidates/review-next', { current: C1, priority: 'low' }),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['priority'] });
      expect(priorityCalls()).toEqual([]);
    }
    // The probe is cached (15 s when not ready): asked once for the three requests above.
    calls = [];
    expect((await get(ADMIN, '/api/candidates/page')).status).toBe(200);
    expect(calls.filter((c) => c.name === 'candidate_ta_priority_bands')).toEqual([]);
  });

  it('the readiness probe asks the batch read with an empty array, at most once a minute', async () => {
    vi.stubEnv('TA_PRIORITY_ENABLED', 'on');
    withPriority();
    calls = [];
    await get(ADMIN, '/api/candidates/page?priority=high');
    await get(ADMIN, '/api/candidates/facets?priority=high');
    const probes = calls.filter((c) => c.name === 'candidate_ta_priority_bands');
    expect(probes).toEqual([{ name: 'candidate_ta_priority_bands', args: { p_candidate_ids: [] } }]);
  });
});

describe('facets, review-next, pick and the Dashboard', () => {
  it('facets: the counts the page shows, one call', async () => {
    const res = await get(VIEWER, '/api/candidates/facets?review=not_reviewed&ashby=active');
    expect(res.status).toBe(200);
    expect(listCalls().map((c) => c.name)).toEqual(['candidate_list_facets']);
    expect(listCalls()[0]!.args.p_query).toMatchObject({ review: 'not_reviewed', job_state: 'enabled', staff: false });
    expect(res.body).toMatchObject({ total: 27, review: { all: 27, not_reviewed: 3, reviewed: 2 }, job_state: { all: 27, active: 10, paused: 1 } });
    expect('repair_claimable' in res.body).toBe(false);
  });

  it('review-next: a UUID current is required (#551: ids are UUIDs), any case; POST carries search text', async () => {
    expect((await get(ADMIN, '/api/candidates/review-next')).status).toBe(400);
    expect((await get(ADMIN, '/api/candidates/review-next?current=not-a-uuid')).status).toBe(400);
    const res = await get(ADMIN, `/api/candidates/review-next?review=not_reviewed&current=${C1.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(listCalls()[0]!.args).toMatchObject({ p_current: C1 });
    expect(res.body).toEqual({ next_id: C2, others_not_reviewed: 2, current_open: true, search_capped: false, facts_as_of: 'x', pending_refresh: 0 });
    expect((await get(ADMIN, `/api/candidates/review-next?current=${C1}&q=made`)).status).toBe(400);
    expect((await post(ADMIN, '/api/candidates/review-next', { current: C1, q: 'made' })).status).toBe(200);
  });

  it('pick: admin and interviewer (M056), POST only, at least 3 characters and a word of 3, at most 50 rows', async () => {
    expect((await post(VIEWER, '/api/candidates/pick', { q: 'made' })).status).toBe(403);
    expect((await get(ADMIN, '/api/candidates/pick?q=made')).status).toBe(400);
    for (const body of [{ q: ' ma ' }, { q: 'a b' }, { q: 'ab cd' }, { q: 'made', limit: 51 }, { q: 'made', limit: 0 }, { q: 'made', zz: 1 }]) {
      expect((await post(ADMIN, '/api/candidates/pick', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(listCalls()).toEqual([]);
    const res = await post(ADMIN, '/api/candidates/pick', { q: 'Made Up', limit: 5 });
    expect(res.status).toBe(200);
    expect(listCalls()[0]!.args).toMatchObject({ p_limit: 5 });
    expect(listCalls()[0]!.args.p_query).toMatchObject({ owner_id: null, terms: ['Made', 'Up'], with_phone: true });
    // What the booking panel's status line reads ("Queued (dialed 2)"), as on the legacy list.
    expect(res.body).toEqual({ candidates: [{
      id: C1, name: 'Made Up 1', role_id: null, status_key: 'queued', status: 'queued', phone_state: 'awaiting_retry',
      phone_state_reason: 'no_answer', dial_count: 2,
    }] });
    const asInterviewer = await post(INTERVIEWER, '/api/candidates/pick', { q: 'Made Up', limit: 5 });
    expect(asInterviewer.status).toBe(200);
    expect(asInterviewer.body).toEqual(res.body);
    expect(listCalls()[1]!.args).toEqual(listCalls()[0]!.args);
  });

  it('every server row carries rubric, as the SQL answers it or null, never absent (absent = ratings unavailable)', async () => {
    const ratings = { role_id: '0b000000-0000-4000-8000-000000000001', ratings: { communication: [3, 'abcdefabcdef'] } };
    const base = engine.rpc!;
    // Row 1 as the SQL answers a candidate with no rating (null), row 2 with ratings; a row the SQL sent
    // without the field (an older function) is answered with null, never without it.
    const withRubric = (r: Record<string, unknown>, i: number) => (i === 0 ? { ...r, rubric: null } : { ...r, rubric: ratings });
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
      const d = out.data;
      if (d && Array.isArray(d.rows)) return { data: { ...d, rows: [sqlRow(C1), sqlRow(C2)].map(withRubric) }, error: null };
      if (d && Array.isArray(d.recent)) return { data: { ...d, recent: [sqlRow(C1), sqlRow(C2)].map(withRubric) }, error: null };
      return out;
    };
    const answers = [
      (await get(ADMIN, '/api/candidates/page')).body.rows,
      (await post(ADMIN, '/api/candidates/page', { q: 'Made' })).body.rows,
      (await get(VIEWER, '/api/candidates/page?status=queued')).body.rows,
      (await get(ADMIN, '/api/dashboard/summary')).body.recent,
      (await get(VIEWER, '/api/dashboard/summary')).body.recent,
    ] as Record<string, unknown>[][];
    for (const rows of answers) {
      expect(rows).toHaveLength(2);
      expect(rows[0]!.rubric).toBeNull();
      expect(rows[1]!.rubric).toEqual(ratings);
    }
    engine.rpc = base;
    const plain = (await get(ADMIN, '/api/candidates/page')).body.rows as Record<string, unknown>[];
    expect(Object.prototype.hasOwnProperty.call(plain[0], 'rubric')).toBe(true);
    expect(plain[0]!.rubric).toBeNull();
  });

  it('dashboard: the average rounded as /candidates/summary rounds it; recent rows redacted', async () => {
    const res = await get(VIEWER, '/api/dashboard/summary');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 27, assessed_count: 3, average_score: 63.8, recommendation_distribution: { advance: 3, hold: 2, reject: 0 } });
    expect(res.body.added_per_day).toHaveLength(14);
    expect(res.body.added_per_day[13]).toEqual({ day: '2026-12-14', count: 4 });
    expect(res.body.phone_progress_unknown).toBe(true);
    // The window ends on the API's UTC date, sent in the query object.
    expect(listCalls().find((c) => c.name === 'candidate_dashboard_summary')!.args.p_query)
      .toMatchObject({ today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(res.body.recent[0].phone_e164).toBeNull();
    expect(res.body.recent[0].phone_state_reason).toBeNull();
  });

  it('R1 review-next: a UUID current is required, list keys are bounded', async () => {
    expect((await get(ADMIN, '/api/interview-rounds/review-next')).status).toBe(400);
    expect((await get(ADMIN, '/api/interview-rounds/review-next?current=nope')).status).toBe(400);
    expect((await get(ADMIN, `/api/interview-rounds/review-next?current=${C1}&view=${'x'.repeat(33)}`)).status).toBe(400);
    expect((await get(ADMIN, `/api/interview-rounds/review-next?current=${C1}&view=a&view=b`)).status).toBe(400);
  });

  it('none of the new reads writes an audit row', async () => {
    for (const path of GET_ROUTES.slice(0, 4)) await get(ADMIN, path);
    for (const [path, body] of POST_ROUTES) await post(ADMIN, path, body);
    expect(audits).toEqual([]);
  });

  it('the shared view-only viewer is kept out by the allow-list gate', () => {
    for (const path of ['/api/candidates/page', '/api/candidates/facets', '/api/candidates/review-next', '/api/candidates/pick',
      '/api/dashboard/summary', '/api/interview-rounds/review-next']) {
      expect(isSharedViewerRoute('GET', path), path).toBe(false);
      expect(isSharedViewerRoute('POST', path), path).toBe(false);
    }
  });
});

describe('the read repair: one per scope per process (design 3m)', () => {
  const store = {} as CandidateFactsStore;
  const config = () => ({ ...loadCandidateFactsConfig(), readRepairMs: 150 });
  const page = { page: 1, size: 10, sort: null, dir: 'desc' as const };
  const claimed = (n: number): PassOutcome => ({ claimed: n, written: n, unchanged: 0, failedCandidates: 0, failed: false });

  it('nothing claimable (nothing dirty, or the background refresher holds the marks): one call, no repair', async () => {
    const refresh = vi.fn();
    const rpc = vi.fn(async () => ({ data: { ...PAGE, pending_refresh: 40, repair_claimable: false }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config, refresh });
    const out = await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page);
    expect(out).toMatchObject({ kind: 'ok', body: { pending_refresh: 40 } });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(candidateListRepairsStarted()).toBe(0);
  });

  it('ten concurrent reads with claimable marks start exactly one repair, and read again once it refreshed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const refresh = vi.fn()
      .mockImplementationOnce(async () => { await gate; return claimed(7); })
      .mockImplementation(async () => claimed(0));
    let n = 0;
    const rpc = vi.fn(async () => {
      n += 1;
      return { data: { ...PAGE, pending_refresh: n <= 10 ? 7 : 0, repair_claimable: n <= 10 }, error: null };
    });
    const reader = createCandidateListReader({ client: { rpc }, store, config, refresh });
    const reads = Array.from({ length: 10 }, (_, i) =>
      (i % 2 ? reader.facets({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page)
        : reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page)));
    await new Promise((r) => setTimeout(r, 10));
    release();
    const outs = await Promise.all(reads);
    expect(candidateListRepairsStarted()).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenNthCalledWith(1, { limit: 50, ownerId: null });
    expect(rpc).toHaveBeenCalledTimes(20);
    for (const out of outs) expect(out).toMatchObject({ kind: 'ok', body: { pending_refresh: 0 } });
  });

  it('a repair that outlives a read\'s budget is joined by the next reads, never multiplied', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const refresh = vi.fn().mockImplementationOnce(async () => { await gate; return claimed(0); });
    const rpc = vi.fn(async () => ({ data: { ...PAGE, pending_refresh: 3, repair_claimable: true }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config: () => ({ ...config(), readRepairMs: 20 }), refresh });
    const first = await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page);
    expect(first).toMatchObject({ kind: 'ok', body: { pending_refresh: 3 } });
    await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page);
    // An interviewer joins the running all-candidates repair rather than start their own.
    await reader.page({ id: INTERVIEWER.id, appRole: 'interviewer' }, NO_CANDIDATE_FILTERS, page);
    expect(candidateListRepairsStarted()).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
  });

  it('an interviewer\'s repair covers every candidate, as an admin\'s (M056)', async () => {
    const refresh = vi.fn(async () => claimed(0));
    const rpc = vi.fn(async () => ({ data: { ...PAGE, repair_claimable: true }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config, refresh });
    await reader.reviewNext({ id: INTERVIEWER.id, appRole: 'interviewer' }, NO_CANDIDATE_FILTERS, page, C1);
    expect(refresh).toHaveBeenCalledWith({ limit: 50, ownerId: null });
  });

  it('LIST_READ_REPAIR_MS=0 turns the repair off; the pick never repairs', async () => {
    const refresh = vi.fn();
    const rpc = vi.fn(async () => ({ data: { ...PAGE, candidates: [], repair_claimable: true }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config: () => ({ ...config(), readRepairMs: 0 }), refresh });
    await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, page);
    const picker = createCandidateListReader({ client: { rpc }, store, config, refresh });
    await picker.pick({ id: ADMIN.id, appRole: 'admin' }, 'made', 20);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('a row leaves in the legacy shape, redacted twice', () => {
  it('legacy key order; a viewer loses the number and the reason, an interviewer nothing', () => {
    const raw = sqlRow(C1);
    // ta_priority (0244) is on-or-none behind TA_PRIORITY_ENABLED (off here): every other key, in order.
    expect(Object.keys(shapeListRow(raw, 'admin'))).toEqual(LIST_ROW_KEYS.filter((k) => k !== 'ta_priority'));
    expect(shapeListRow(raw, 'admin')).toMatchObject({ phone_e164: '+910000000001', phone_state_reason: 'no_answer_budget_exhausted' });
    expect(shapeListRow(raw, 'interviewer')).toEqual(shapeListRow(raw, 'admin'));
    expect(shapeListRow(raw, 'recruiter' as never)).toMatchObject({ phone_e164: null, phone_state_reason: null });
    expect(shapeListRow(raw, 'viewer')).toMatchObject({ phone_e164: null, phone_state_reason: null });
    expect('phone_raw' in shapeListRow({ ...raw, phone_raw: 'x' }, 'viewer')).toBe(false);
  });
});

describe('notifications: one read, with the name in server mode (design 3g)', () => {
  const OWN = '0d000000-0000-4000-8000-000000000101';
  const OTHER = '0d000000-0000-4000-8000-000000000102';
  const intent = (i: number, candidate: string | null) => ({
    id: `0e000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'screening_completed', candidate_id: candidate,
    consent_verified: i % 2 === 0, created_at: new Date(Date.UTC(2026, 10, 20) + i * 60_000).toISOString(),
  });

  beforeEach(() => {
    engine.tables.candidates = [{ id: OWN, owner_id: INTERVIEWER.id, name: 'Own Person' }, { id: OTHER, owner_id: ADMIN.id, name: 'Other Person' }];
    engine.tables.notification_intents = [intent(1, OWN), intent(2, OTHER), intent(3, OWN), intent(4, null)];
  });

  it('an interviewer reads every intent as an admin does (M056): newest first, as the legacy path, in one read, with the name', async () => {
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    const legacy = await get(INTERVIEWER, '/api/notifications');
    expect(legacy.body.intents.every((i: object) => !('candidate_name' in i))).toBe(true);
    vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
    engine.queries.length = 0;
    const joined = await get(INTERVIEWER, '/api/notifications');
    expect(joined.status).toBe(200);
    expect(joined.body.intents.map(({ candidate_name: _n, ...rest }: Record<string, unknown>) => rest)).toEqual(legacy.body.intents);
    expect(joined.body.intents.map((i: { candidate_name: unknown }) => i.candidate_name)).toEqual([null, 'Own Person', 'Other Person', 'Own Person']);
    expect(joined.body.intents.map((i: { candidate_id: string | null }) => i.candidate_id)).toEqual([null, OWN, OTHER, OWN]);
    expect(engine.queries.map((q) => q.table)).toEqual(['notification_intents']);
    expect(joined.body).toEqual((await get(ADMIN, '/api/notifications')).body);
  });

  it('an admin reads every intent, with the name in server mode only (null with no candidate)', async () => {
    const res = await get(ADMIN, '/api/notifications');
    expect(res.body.intents).toHaveLength(4);
    expect(res.body.intents.map((i: { candidate_name: unknown }) => i.candidate_name)).toEqual([null, 'Own Person', 'Other Person', 'Own Person']);
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    const legacy = await get(ADMIN, '/api/notifications');
    expect(legacy.body.intents.every((i: object) => !('candidate_name' in i))).toBe(true);
  });
});

describe('the answers match their OpenAPI documents', () => {
  const spec = parseYamlDocument(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'openapi', 'openapi.yaml'), 'utf8'));
  const schemaOf = (path: string, method: 'get' | 'post' = 'get', status = '200') =>
    ((((((spec.paths as YMap)[path] as YMap)[method] as YMap).responses as YMap)[status] as YMap).content as YMap)['application/json'] as YMap;

  for (const [path, method, url, body, u] of [
    ['/api/candidates/page', 'get', '/api/candidates/page', null, ADMIN],
    ['/api/candidates/page', 'get', `/api/candidates/page?after=${C1}`, null, VIEWER],
    ['/api/candidates/page', 'get', '/api/candidates/page?page=300', null, ADMIN],
    ['/api/candidates/page', 'post', '/api/candidates/page', { q: 'made' }, ADMIN],
    ['/api/candidates/facets', 'get', '/api/candidates/facets', null, ADMIN],
    ['/api/candidates/facets', 'post', '/api/candidates/facets', { q: 'made' }, VIEWER],
    ['/api/candidates/review-next', 'get', `/api/candidates/review-next?current=${C1}`, null, INTERVIEWER],
    ['/api/candidates/review-next', 'post', '/api/candidates/review-next', { current: C1, q: 'made' }, INTERVIEWER],
    ['/api/candidates/pick', 'post', '/api/candidates/pick', { q: 'made' }, ADMIN],
    ['/api/dashboard/summary', 'get', '/api/dashboard/summary', null, VIEWER],
  ] as const) {
    it(`${method.toUpperCase()} ${url}`, async () => {
      const res = method === 'get' ? await get(u, url) : await post(u, url, body);
      expect(res.status).toBe(200);
      expect(validateSchema(res.body, schemaOf(path, method).schema, spec)).toEqual([]);
    });
  }

  it('the 422 answer is documented', async () => {
    const res = await get(ADMIN, '/api/candidates/page?zz=x');
    expect(validateSchema(res.body, schemaOf('/api/candidates/page', 'get', '422').schema, spec)).toEqual([]);
  });

  it('the Rubric group and its skipped form are documented', async () => {
    const role = '0b000000-0000-4000-8000-000000000001';
    const base = engine.rpc!;
    for (const rubric of [
      { role_id: role, rated_total: 3, earlier_version: 1, metrics: [{ key: 'communication', counts: [0, 1, 1, 1] }] },
      { role_id: role, skipped: true },
    ]) {
      engine.rpc = (name, args) => {
        const out = base(name, args) as { data: Record<string, unknown> | null; error: null };
        return name === 'candidate_list_facets' ? { data: { ...out.data, rubric }, error: null } : out;
      };
      const res = await get(ADMIN, '/api/candidates/facets');
      expect(res.body.rubric).toEqual(rubric);
      expect(validateSchema(res.body, schemaOf('/api/candidates/facets').schema, spec)).toEqual([]);
      // Each shape against its own variant (the validator here does not read oneOf).
      const schemas = (spec.components as YMap).schemas as YMap;
      const skipped = 'skipped' in rubric;
      expect(validateSchema(res.body.rubric, schemas[skipped ? 'CandidateListRubricGroupSkipped' : 'CandidateListRubricGroup'], spec)).toEqual([]);
      expect(validateSchema(res.body.rubric, schemas[skipped ? 'CandidateListRubricGroup' : 'CandidateListRubricGroupSkipped'], spec)).not.toEqual([]);
      if (skipped) {
        // A skipped answer never carries the counts: the web keeps the group it last asked for.
        expect(Object.keys(res.body.rubric).sort()).toEqual(['role_id', 'skipped']);
      }
    }
    engine.rpc = base;
  });

  it('an unknown facets key is answered 422 naming it in `keys` (an older API names rubric_group so)', async () => {
    const res = await get(ADMIN, '/api/candidates/facets?rubric_group=0&zz=1&aa=2');
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['aa', 'zz'] });
    const body = await post(ADMIN, '/api/candidates/facets', { rubric_group: 0, zz: 1 });
    expect(body.status).toBe(422);
    expect(body.body).toEqual({ error: 'unsupported_filter', keys: ['zz'] });
  });

  it('an extra field is a contract break (additionalProperties false)', async () => {
    const res = await get(ADMIN, '/api/candidates/page');
    expect(validateSchema({ ...res.body, owner_id: 'x' }, schemaOf('/api/candidates/page').schema, spec)).not.toEqual([]);
  });

  it('/api/me documents serverCandidateList', async () => {
    const res = await get(ADMIN, '/api/me');
    const me = (spec.components as YMap).schemas as YMap;
    expect(validateSchema(res.body, me.MeResponse, spec)).toEqual([]);
  });
});

describe('the candidate groups and the date filters (0207)', () => {
  const GROUP_COUNTS = { in_process: 3, select: 2, borderline: 1, reject: 0, no_response: 9, disconnected: 4, advanced: 2, hired: 1 };
  const withGroups = () => {
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: unknown; error: unknown };
      const d = out.data as Record<string, unknown>;
      if (name === 'candidate_list_page') {
        return { data: { ...d, rows: [
          { ...sqlRow(C1), group: 'disconnected', group_sub: 'archived_unscreened', scorecard_at: null },
          { ...sqlRow(C2), group: 'queued', group_sub: 'x', scorecard_at: '2026-12-16T05:00:00+00:00' },
        ] }, error: null };
      }
      if (name === 'candidate_list_facets') {
        // `reject` is absent: the answer still carries all eight.
        const { reject: _r, ...partial } = GROUP_COUNTS;
        return { data: { ...d, group: partial, group_sub: { archived_unscreened: 1, phone_failed: 3 }, group_total: 22, group_pending: 0 }, error: null };
      }
      return out;
    };
  };

  it('groups and dates are read as the page sends them, by GET and POST, on page, facets and review-next', async () => {
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?group=hired,select,bogus&added_from=2026-12-10&added_to=2026-12-16'),
      () => post(ADMIN, '/api/candidates/page', { group: 'select,hired', added_from: '2026-12-10', added_to: '2026-12-16', q: 'made' }),
      () => get(VIEWER, '/api/candidates/facets?group=select,hired&added_from=2026-12-10&added_to=2026-12-16'),
      () => post(INTERVIEWER, '/api/candidates/facets', { group: 'hired,select', added_from: '2026-12-10', added_to: '2026-12-16' }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&group=select,hired&added_from=2026-12-10&added_to=2026-12-16`),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({
        groups: ['select', 'hired'], added_from: '2026-12-10', added_to: '2026-12-16', scored_from: null, scored_to: null,
      });
    }
    calls = [];
    await get(ADMIN, '/api/candidates/page?scored_to=2026-12-16');
    expect(listCalls()[0]!.args.p_query).toMatchObject({ groups: [], added_from: null, added_to: null, scored_from: null, scored_to: '2026-12-16' });
  });

  it('status takes the Disconnected sub-statuses that are not status keys', async () => {
    await get(ADMIN, '/api/candidates/page?status=archived_unscreened,stage_conflict,phone_failed,nonsense');
    expect(listCalls()[0]!.args.p_query).toMatchObject({ statuses: ['phone_failed', 'stage_conflict', 'archived_unscreened'] });
  });

  it('a malformed, impossible or reversed day is a 400 (never dropped), and calls nothing', async () => {
    for (const q of [
      'added_from=16-12-2026', 'added_to=2026-12-32', 'scored_from=2026-02-30', 'scored_from=2026-12-17&scored_to=2026-12-16',
      'added_from=2026-1-1', `added_to=${'9'.repeat(17)}`, 'added_from=1999-12-31',
    ]) {
      calls = [];
      const res = await get(ADMIN, `/api/candidates/page?${q}`);
      expect(res.status, q).toBe(400);
      expect(listCalls(), q).toEqual([]);
    }
    expect((await post(ADMIN, '/api/candidates/facets', { scored_from: '2026-12-17', scored_to: '2026-12-01' })).status).toBe(400);
    expect((await get(ADMIN, `/api/candidates/page?group=${'a'.repeat(257)}`)).status).toBe(400);
  });

  it('old links keep working: `ashby` still filters by job state; an unknown key is still a 422', async () => {
    await get(ADMIN, '/api/candidates/page?ashby=paused');
    expect(listCalls()[0]!.args.p_query).toMatchObject({ job_state: 'paused', groups: [] });
    const res = await get(ADMIN, '/api/candidates/page?added=7d');
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['added'] });
  });

  it('every row carries group, group_sub and scorecard_at; a value outside the eight is null, a sub-status only on Disconnected', async () => {
    withGroups();
    const rows = (await get(ADMIN, '/api/candidates/page')).body.rows as Record<string, unknown>[];
    expect(rows.map((r) => [r.group, r.group_sub, r.scorecard_at])).toEqual([
      ['disconnected', 'archived_unscreened', null],
      [null, null, '2026-12-16T05:00:00+00:00'],
    ]);
    const recent = (await get(ADMIN, '/api/dashboard/summary')).body.recent as Record<string, unknown>[];
    for (const row of recent) for (const k of ['group', 'group_sub', 'scorecard_at']) expect(Object.prototype.hasOwnProperty.call(row, k), k).toBe(true);
  });

  it('facets answer all eight groups (zeros included), the sub-statuses, the total and the pending rows', async () => {
    withGroups();
    const body = (await get(VIEWER, '/api/candidates/facets')).body;
    expect(body.group).toEqual(GROUP_COUNTS);
    expect(Object.keys(body.group)).toEqual(['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired']);
    expect(body.group_sub).toEqual({ archived_unscreened: 1, phone_failed: 3 });
    expect(body.group_total).toBe(22);
    expect(body.group_pending).toBe(0);
    expect(Object.values(body.group as Record<string, number>).reduce((a, b) => a + b, 0) + body.group_pending).toBe(body.group_total);
  });

  it('the new keys and fields are documented', () => {
    const spec = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8');
    for (const k of ['name: group', 'name: added_from', 'name: added_to', 'name: scored_from', 'name: scored_to', 'group_pending:', 'scorecard_at:']) {
      expect(spec, k).toContain(k);
    }
  });
});

describe('the lead type (0218)', () => {
  const LANES = { all: 9, warm: 5, cold: 3 };
  /** A database with 0218: lead_ready on page, facets and the walk; the lane counts; each row's lane. */
  const with0218 = () => {
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: unknown };
      if (name === 'candidate_list_page') {
        return { data: { ...out.data, lead_ready: true, rows: [{ ...sqlRow(C1), lead_lane: 'cold' }, { ...sqlRow(C2), lead_lane: 'hot' }] }, error: null };
      }
      if (name === 'candidate_list_facets') return { data: { ...out.data, lead: LANES, lead_ready: true }, error: null };
      if (name === 'candidate_list_review_next') return { data: { ...out.data, lead_ready: true }, error: null };
      return out;
    };
  };

  it('is read as the page sends it, by GET and POST, on page, facets and review-next; any other value is dropped', async () => {
    with0218();
    for (const [call, lead] of [
      [() => get(ADMIN, '/api/candidates/page?lead=cold'), 'cold'],
      [() => post(ADMIN, '/api/candidates/page', { lead: 'warm', q: 'made' }), 'warm'],
      [() => get(VIEWER, '/api/candidates/facets?lead=warm'), 'warm'],
      [() => get(ADMIN, `/api/candidates/review-next?current=${C1}&lead=cold`), 'cold'],
      [() => get(ADMIN, '/api/candidates/page?lead=Cold'), null],
      [() => get(ADMIN, '/api/candidates/page'), null],
    ] as const) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ lead });
    }
  });

  it('rows carry lead_lane (anything else is null) and the facets carry the lane counts', async () => {
    with0218();
    const rows = (await get(ADMIN, '/api/candidates/page?lead=cold')).body.rows as Record<string, unknown>[];
    expect(rows.map((r) => r.lead_lane)).toEqual(['cold', null]);
    // lead_lane is the last key on every row; only the switched review priority (0244) follows it.
    expect(LIST_ROW_KEYS.slice(-2)).toEqual(['lead_lane', 'ta_priority']);
    const facets = (await get(ADMIN, '/api/candidates/facets')).body;
    expect(facets.lead).toEqual(LANES);
  });

  it('a database before 0218: no lead filter answers as before (lead_lane null, no counts); a lead filter is a 422, never a wider list', async () => {
    const page = (await get(ADMIN, '/api/candidates/page')).body;
    expect(page.rows[0].lead_lane).toBeNull();
    expect((await get(ADMIN, '/api/candidates/facets')).body).not.toHaveProperty('lead');
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?lead=cold'),
      () => post(ADMIN, '/api/candidates/facets', { lead: 'warm' }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&lead=warm`),
    ]) {
      const res = await call();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['lead'] });
    }
  });

  it('the key, the row field and the counts are documented', async () => {
    with0218();
    const text = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8');
    for (const k of ['name: lead', 'lead_lane:']) expect(text, k).toContain(k);
    const spec = parseYamlDocument(text);
    const facets = ((((((spec.paths as YMap)['/api/candidates/facets'] as YMap).get as YMap).responses as YMap)['200'] as YMap)
      .content as YMap)['application/json'] as YMap;
    expect(validateSchema((await get(ADMIN, '/api/candidates/facets')).body, facets.schema, spec)).toEqual([]);
  });
});

describe('the bucket filter (0227)', () => {
  const B1 = '0e000000-0000-4000-8000-0000000000b1';
  /** A database with 0227: bucket_ready on page, facets and the walk. */
  const with0227 = () => {
    const base = engine.rpc!;
    engine.rpc = (name, args) => {
      const out = base(name, args) as { data: Record<string, unknown> | null; error: unknown };
      if (name === 'candidate_list_page' || name === 'candidate_list_facets' || name === 'candidate_list_review_next') {
        return { data: { ...out.data, bucket_ready: true }, error: null };
      }
      return out;
    };
  };

  it('is read as the page sends it, by GET and POST, on page, facets and review-next, in lower case, with the principal as the acting user', async () => {
    with0227();
    for (const [call, who] of [
      [() => get(ADMIN, `/api/candidates/page?bucket=${B1}`), ADMIN],
      [() => post(ADMIN, '/api/candidates/page', { bucket: B1.toUpperCase(), q: 'made' }), ADMIN],
      [() => get(VIEWER, `/api/candidates/facets?bucket=${B1}`), VIEWER],
      [() => post(INTERVIEWER, '/api/candidates/facets', { bucket: B1 }), INTERVIEWER],
      [() => get(ADMIN, `/api/candidates/review-next?current=${C1}&bucket=${B1}`), ADMIN],
    ] as const) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ bucket: B1, bucket_user: who.id });
    }
  });

  it('no bucket: the query carries a null bucket and no acting user, and the answer is the old one', async () => {
    for (const path of ['/api/candidates/page', '/api/candidates/page?bucket=', '/api/candidates/facets']) {
      calls = [];
      const res = await get(ADMIN, path);
      expect(res.status, path).toBe(200);
      expect(listCalls()[0]!.args.p_query).toMatchObject({ bucket: null, bucket_user: null });
    }
    calls = [];
    expect((await get(ADMIN, '/api/candidates/page')).body).toEqual((await get(ADMIN, '/api/candidates/page?bucket=')).body);
  });

  it('a request can never name the acting user: bucket_user is an unsupported key (422), in the query and in the body', async () => {
    with0227();
    for (const call of [
      () => get(ADMIN, `/api/candidates/page?bucket=${B1}&bucket_user=${ADMIN.id}`),
      () => post(ADMIN, '/api/candidates/page', { bucket: B1, bucket_user: ADMIN.id }),
      () => post(ADMIN, '/api/candidates/facets', { bucket_user: ADMIN.id }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&bucket_user=${ADMIN.id}`),
    ]) {
      calls = [];
      const res = await call();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['bucket_user'] });
      expect(listCalls()).toEqual([]);
    }
  });

  it('a bucket that is not a UUID is a 400 and reads nothing (never dropped, which would list everybody)', async () => {
    with0227();
    for (const call of [
      () => get(ADMIN, '/api/candidates/page?bucket=nope'),
      () => get(ADMIN, `/api/candidates/page?bucket=${B1}x`),
      () => post(ADMIN, '/api/candidates/page', { bucket: 'nope' }),
      () => post(ADMIN, '/api/candidates/facets', { bucket: 12 }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&bucket=%27%3Bdrop`),
    ]) {
      calls = [];
      expect((await call()).status).toBe(400);
      expect(listCalls()).toEqual([]);
    }
  });

  it('a database before 0227: no bucket answers as before; a bucket filter is a 422 naming bucket, never a wider list', async () => {
    expect((await get(ADMIN, '/api/candidates/page')).status).toBe(200);
    for (const call of [
      () => get(ADMIN, `/api/candidates/page?bucket=${B1}`),
      () => post(ADMIN, '/api/candidates/facets', { bucket: B1 }),
      () => get(ADMIN, `/api/candidates/review-next?current=${C1}&bucket=${B1}`),
    ]) {
      const res = await call();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['bucket'] });
    }
  });

  it('a lane and a bucket together on a database with neither name both keys', async () => {
    const res = await get(ADMIN, `/api/candidates/page?bucket=${B1}&lead=cold`);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'unsupported_filter', keys: ['lead', 'bucket'] });
  });

  it('the pick and the Dashboard never carry a bucket', async () => {
    with0227();
    calls = [];
    await get(ADMIN, '/api/dashboard/summary');
    await post(ADMIN, '/api/candidates/pick', { q: 'made' });
    expect(listCalls().length).toBeGreaterThan(0);
    for (const c of listCalls()) {
      const q = c.args.p_query as Record<string, unknown> | undefined;
      if (q) expect(q).toMatchObject({ bucket: null, bucket_user: null });
    }
  });

  it('the key is documented on the three reads, and a bucket the user cannot open is documented as an empty list', () => {
    const text = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi/openapi.yaml'), 'utf8');
    expect(text.match(/name: bucket\n/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(text).toContain('EMPTY list with total 0');
  });
});
