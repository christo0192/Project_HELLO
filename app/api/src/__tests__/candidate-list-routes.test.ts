/**
 * M045 S10: the server-side list routes over HTTP (routes/candidate-list.ts, routes/dashboard.ts,
 * the R1 walk in routes/r1.ts, /api/me and the notifications join): the switch, the principal's
 * scope and redactions as the SQL is asked for them, the second redaction of every row, validation,
 * the read repair, failures, no audit row, and the shared viewer kept out.
 *
 * What the SQL answers for a query is proven against the page's own functions in Postgres
 * (candidate-list-server-parity.test.ts renders candidate_list_reads_assert.sql); here the database
 * is the in-memory PostgREST double, its rpc stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { scaleDb as engine } from './support/scale-db.js';
import { isSharedViewerRoute } from '../lib/shared-viewer-routes.js';
import { createCandidateListReader, LIST_ROW_KEYS, shapeListRow } from '../lib/candidate-list-read.js';
import { NO_CANDIDATE_FILTERS } from '../lib/candidate-list-query.js';
import { loadCandidateFactsConfig } from '../lib/candidate-facts/config.js';
import type { RepairOutcome } from '../lib/candidate-facts/refresher.js';
import type { CandidateFactsStore } from '../lib/candidate-facts/store.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function appFor(u: AuthUser) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(u, JWT) },
    auditSinkOverride: async (event: unknown) => { audits.push(event); },
  });
}

const get = (u: AuthUser, path: string) => request(appFor(u)).get(path).set('Authorization', `Bearer ${JWT}`).timeout(5000);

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

const PAGE = { rows: [sqlRow(C1)], has_more: false, total: 1, total_capped: false, capped: false, anchor_missing: false, facts_as_of: '2026-12-11T00:00:00+00:00', pending_refresh: 0 };

function answer(name: string): unknown {
  switch (name) {
    case 'candidate_list_page': return PAGE;
    case 'candidate_list_facets': return {
      total: 27, status: { queued: 10 }, recommendation: { advance: 3 }, resume_review: { ready: 3 }, intake_type: {},
      assessed_total: 5, assessed: 5, job_state: { all: 27, active: 10, paused: 1 }, review: { all: 27, not_reviewed: 3, reviewed: 2 },
      visible: 27, arriving: { count: 2, oldest_created_at: '2026-11-20T17:13:00+00:00' }, phone_progress_unknown: true,
      phone_searchable: true, search_capped: false, facts_as_of: '2026-12-11T00:00:00+00:00', pending_refresh: 0,
    };
    case 'candidate_list_review_next': return { next_id: C2, others_not_reviewed: 2, search_capped: false, facts_as_of: 'x', pending_refresh: 0 };
    case 'candidate_list_pick': return { candidates: [{ id: C1, name: 'Made Up 1', role_id: null, status_key: 'queued' }] };
    case 'candidate_dashboard_summary': return {
      total: 27, arriving: 2, status: { queued: 10 }, recommendation_distribution: { advance: 3, hold: 2, reject: 0 },
      assessed_count: 3, score_sum: 191.5, recent: [sqlRow(C1)], facts_as_of: 'x', pending_refresh: 0,
    };
    default: return null;
  }
}

beforeEach(() => {
  engine.reset();
  audits = [];
  calls = [];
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

const ROUTES = [
  '/api/candidates/page',
  '/api/candidates/facets',
  `/api/candidates/review-next?current=${C1}`,
  '/api/candidates/pick?q=made',
  '/api/dashboard/summary',
  `/api/interview-rounds/review-next?current=${C1}`,
];

describe('the switch: CANDIDATE_LIST_MODE', () => {
  for (const mode of ['', 'legacy', 'shadow', 'Server-ish']) {
    it(`"${mode}": every new route answers 404 and calls nothing; /api/me says nothing`, async () => {
      vi.stubEnv('CANDIDATE_LIST_MODE', mode);
      for (const path of ROUTES) {
        const res = await get(ADMIN, path);
        expect(res.status, path).toBe(404);
        expect(res.body).toEqual({ error: 'not_found' });
      }
      expect(calls).toEqual([]);
      const me = await get(ADMIN, '/api/me');
      expect(me.status).toBe(200);
      expect('serverCandidateList' in me.body).toBe(false);
    });
  }

  it('server: /api/me says so, for every staff role', async () => {
    for (const u of [ADMIN, INTERVIEWER, VIEWER]) {
      const me = await get(u, '/api/me');
      expect(me.body.serverCandidateList).toBe(true);
    }
  });

  it('the legacy list and summary are untouched in server mode (they call no read model function)', async () => {
    engine.tables.candidates = [];
    const list = await get(ADMIN, '/api/candidates');
    expect(list.status).toBe(200);
    const summary = await get(ADMIN, '/api/candidates/summary');
    expect(summary.status).toBe(200);
    expect(calls.map((c) => c.name).filter((n) => n.startsWith('candidate_list_') || n.startsWith('candidate_dashboard'))).toEqual([]);
  });
});

describe('GET /api/candidates/page', () => {
  it('as an admin: one database call, the query from the address, the first page', async () => {
    const res = await get(ADMIN, '/api/candidates/page?status=queued,bogus&q=Made%20Up&sort=score&dir=asc&size=25&page=3&rubric=x');
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.name)).toEqual(['candidate_list_page']);
    const args = calls[0]!.args;
    expect(args).toMatchObject({ p_limit: 25, p_offset: 50, p_after: null, p_before: null });
    expect(args.p_query).toMatchObject({
      owner_id: null, staff: true, with_phone: true, statuses: ['queued'], terms: ['made', 'up'], order: 'score_asc',
    });
    expect(res.body).toMatchObject({ page: 3, size: 25, total: 1, page_limit: 80, capped: false, pending_refresh: 0 });
    expect(Object.keys(res.body.rows[0])).toEqual([...LIST_ROW_KEYS]);
    expect(res.body.rows[0].phone_e164).toBe('+910000000001');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('as an interviewer: their own candidates, no phone number even if the database answered one', async () => {
    const res = await get(INTERVIEWER, '/api/candidates/page');
    expect(calls[0]!.args.p_query).toMatchObject({ owner_id: INTERVIEWER.id, staff: true, with_phone: false });
    expect(res.body.rows[0].phone_e164).toBeNull();
    expect(res.body.rows[0].phone_state_reason).toBe('no_answer_budget_exhausted');
  });

  it('as a viewer: no phone number, no phone reason, no phone-digit search', async () => {
    const res = await get(VIEWER, '/api/candidates/page?q=%2B91%2000000%2000025');
    expect(calls[0]!.args.p_query).toMatchObject({
      owner_id: null, staff: false, with_phone: false, whole_phone: null, phone_terms: [null, null, null],
    });
    expect(res.body.rows[0].phone_e164).toBeNull();
    expect(res.body.rows[0].phone_state_reason).toBeNull();
  });

  it('keyset: after a candidate, no offset, no page number', async () => {
    const res = await get(ADMIN, `/api/candidates/page?after=${C1.toUpperCase()}&page=7`);
    expect(res.status).toBe(200);
    expect(calls[0]!.args).toMatchObject({ p_offset: 0, p_after: C1, p_before: null });
    expect(res.body.page).toBeNull();
  });

  it('refuses a repeated key, a role that is not a UUID, after with before, an anchor that is not a UUID', async () => {
    for (const path of [
      '/api/candidates/page?status=queued&status=new',
      '/api/candidates/page?role=not-a-role',
      `/api/candidates/page?after=${C1}&before=${C2}`,
      '/api/candidates/page?after=nope',
      `/api/candidates/page?q=${'x'.repeat(1001)}`,
    ]) {
      const res = await get(ADMIN, path);
      expect(res.status, path).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('a database error is a 503, never an empty list', async () => {
    engine.rpc = () => ({ data: null, error: { message: 'boom', code: 'XX000' } });
    const res = await get(ADMIN, '/api/candidates/page');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });
});

describe('GET /api/candidates/facets, /review-next, /pick and /api/dashboard/summary', () => {
  it('facets: the counts the page shows, one call', async () => {
    const res = await get(VIEWER, '/api/candidates/facets?review=not_reviewed&ashby=active');
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.name)).toEqual(['candidate_list_facets']);
    expect(calls[0]!.args.p_query).toMatchObject({ review: 'not_reviewed', job_state: 'enabled', staff: false });
    expect(res.body).toMatchObject({ total: 27, review: { all: 27, not_reviewed: 3, reviewed: 2 }, job_state: { all: 27, active: 10, paused: 1 } });
  });

  it('review-next: a UUID current is required (#551: ids are UUIDs), any case', async () => {
    expect((await get(ADMIN, '/api/candidates/review-next')).status).toBe(400);
    expect((await get(ADMIN, '/api/candidates/review-next?current=not-a-uuid')).status).toBe(400);
    const res = await get(ADMIN, `/api/candidates/review-next?review=not_reviewed&current=${C1.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(calls[0]!.args).toMatchObject({ p_current: C1 });
    expect(res.body).toEqual({ next_id: C2, others_not_reviewed: 2, search_capped: false, facts_as_of: 'x', pending_refresh: 0 });
  });

  it('pick: interviewer and above, at least 3 characters, at most 50 rows', async () => {
    expect((await get(VIEWER, '/api/candidates/pick?q=made')).status).toBe(403);
    expect((await get(ADMIN, '/api/candidates/pick?q=%20ma%20')).status).toBe(400);
    expect((await get(ADMIN, '/api/candidates/pick?q=made&limit=51')).status).toBe(400);
    expect((await get(ADMIN, '/api/candidates/pick?q=made&limit=0')).status).toBe(400);
    expect(calls).toEqual([]);
    const res = await get(INTERVIEWER, '/api/candidates/pick?q=Made%20Up&limit=5');
    expect(res.status).toBe(200);
    expect(calls[0]!.args).toMatchObject({ p_limit: 5 });
    expect(calls[0]!.args.p_query).toMatchObject({ owner_id: INTERVIEWER.id, terms: ['made', 'up'], with_phone: false });
    expect(res.body).toEqual({ candidates: [{ id: C1, name: 'Made Up 1', role_id: null, status_key: 'queued' }] });
  });

  it('dashboard: the average rounded as /candidates/summary rounds it; recent rows redacted', async () => {
    const res = await get(VIEWER, '/api/dashboard/summary');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 27, assessed_count: 3, average_score: 63.8, recommendation_distribution: { advance: 3, hold: 2, reject: 0 } });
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
    for (const path of ROUTES.slice(0, 5)) await get(ADMIN, path);
    expect(audits).toEqual([]);
  });

  it('the shared view-only viewer is kept out by the allow-list gate', () => {
    for (const path of ['/api/candidates/page', '/api/candidates/facets', '/api/candidates/review-next', '/api/candidates/pick',
      '/api/dashboard/summary', '/api/interview-rounds/review-next']) {
      expect(isSharedViewerRoute('GET', path), path).toBe(false);
    }
  });
});

describe('the read repair (design 3m)', () => {
  const store = {} as CandidateFactsStore;
  const config = () => ({ ...loadCandidateFactsConfig(), readRepairMs: 150 });

  it('nothing dirty: one call, no repair', async () => {
    const repair = vi.fn();
    const rpc = vi.fn(async () => ({ data: { ...PAGE, pending_refresh: 0 }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config, repair });
    const out = await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, { page: 1, size: 10, sort: null, dir: 'desc' });
    expect(out?.pending_refresh).toBe(0);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(repair).not.toHaveBeenCalled();
  });

  it('dirty rows in scope: repairs for at most 150 ms in batches of 50, scoped to the owner, then reads again', async () => {
    const repair = vi.fn(async (): Promise<RepairOutcome> => ({ refreshed: 2, pending: 0, timedOut: false }));
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: { ...PAGE, pending_refresh: 2 }, error: null })
      .mockResolvedValueOnce({ data: { ...PAGE, pending_refresh: 0 }, error: null });
    const reader = createCandidateListReader({ client: { rpc }, store, config, repair });
    const out = await reader.page({ id: INTERVIEWER.id, appRole: 'interviewer' }, NO_CANDIDATE_FILTERS, { page: 1, size: 10, sort: null, dir: 'desc' });
    expect(repair).toHaveBeenCalledWith(
      expect.objectContaining({ store, leaseSeconds: 120 }),
      { budgetMs: 150, batchSize: 50, ownerId: INTERVIEWER.id },
    );
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(out?.pending_refresh).toBe(0);
  });

  it('nothing refreshed within the budget: answers at once with the rows it has and the pending count', async () => {
    const repair = vi.fn(async (): Promise<RepairOutcome> => ({ refreshed: 0, pending: 7, timedOut: true }));
    const rpc = vi.fn(async () => ({ data: { ...PAGE, pending_refresh: 9 }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config, repair });
    const out = await reader.facets({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, { page: 1, size: 10, sort: null, dir: 'desc' });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(out?.pending_refresh).toBe(7);
  });

  it('LIST_READ_REPAIR_MS=0 turns the repair off', async () => {
    const repair = vi.fn();
    const rpc = vi.fn(async () => ({ data: { ...PAGE, pending_refresh: 3 }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config: () => ({ ...config(), readRepairMs: 0 }), repair });
    const out = await reader.page({ id: ADMIN.id, appRole: 'admin' }, NO_CANDIDATE_FILTERS, { page: 1, size: 10, sort: null, dir: 'desc' });
    expect(repair).not.toHaveBeenCalled();
    expect(out?.pending_refresh).toBe(3);
  });

  it('the pick never repairs (it reads candidates itself)', async () => {
    const repair = vi.fn();
    const rpc = vi.fn(async () => ({ data: { candidates: [], pending_refresh: 4 }, error: null }));
    const reader = createCandidateListReader({ client: { rpc }, store, config, repair });
    await reader.pick({ id: ADMIN.id, appRole: 'admin' }, 'made', 20);
    expect(repair).not.toHaveBeenCalled();
  });
});

describe('a row leaves in the legacy shape, redacted twice', () => {
  it('legacy key order; a viewer loses the number and the reason, an interviewer the number', () => {
    const raw = sqlRow(C1);
    expect(Object.keys(shapeListRow(raw, 'admin'))).toEqual([...LIST_ROW_KEYS]);
    expect(shapeListRow(raw, 'admin')).toMatchObject({ phone_e164: '+910000000001', phone_state_reason: 'no_answer_budget_exhausted' });
    expect(shapeListRow(raw, 'interviewer')).toMatchObject({ phone_e164: null, phone_state_reason: 'no_answer_budget_exhausted' });
    expect(shapeListRow(raw, 'viewer')).toMatchObject({ phone_e164: null, phone_state_reason: null });
    expect('phone_raw' in shapeListRow({ ...raw, phone_raw: 'x' }, 'viewer')).toBe(false);
  });
});

describe('notifications: one join for an interviewer in server mode (design 3g)', () => {
  const OWN = '0d000000-0000-4000-8000-000000000101';
  const OTHER = '0d000000-0000-4000-8000-000000000102';
  const intent = (i: number, candidate: string | null) => ({
    id: `0e000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'screening_completed', candidate_id: candidate,
    consent_verified: i % 2 === 0, created_at: new Date(Date.UTC(2026, 10, 20) + i * 60_000).toISOString(),
  });

  beforeEach(() => {
    engine.tables.candidates = [{ id: OWN, owner_id: INTERVIEWER.id }, { id: OTHER, owner_id: ADMIN.id }];
    engine.tables.notification_intents = [intent(1, OWN), intent(2, OTHER), intent(3, OWN), intent(4, null)];
  });

  it('the same intents, newest first, as the legacy path, in one read', async () => {
    vi.stubEnv('CANDIDATE_LIST_MODE', 'legacy');
    const legacy = await get(INTERVIEWER, '/api/notifications');
    vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
    engine.queries.length = 0;
    const joined = await get(INTERVIEWER, '/api/notifications');
    expect(joined.status).toBe(200);
    expect(joined.body).toEqual(legacy.body);
    expect(joined.body.intents.map((i: { candidate_id: string }) => i.candidate_id)).toEqual([OWN, OWN]);
    expect(engine.queries.map((q) => q.table)).toEqual(['notification_intents']);
  });

  it('an admin reads as before', async () => {
    const res = await get(ADMIN, '/api/notifications');
    expect(res.body.intents).toHaveLength(4);
  });
});

describe('the answers match their OpenAPI documents', () => {
  const spec = parseYamlDocument(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'openapi', 'openapi.yaml'), 'utf8'));
  const schemaOf = (path: string) =>
    ((((((spec.paths as YMap)[path] as YMap).get as YMap).responses as YMap)['200'] as YMap).content as YMap)['application/json'] as YMap;

  for (const [path, url, u] of [
    ['/api/candidates/page', '/api/candidates/page', ADMIN],
    ['/api/candidates/page', `/api/candidates/page?after=${C1}`, VIEWER],
    ['/api/candidates/facets', '/api/candidates/facets', ADMIN],
    ['/api/candidates/review-next', `/api/candidates/review-next?current=${C1}`, INTERVIEWER],
    ['/api/candidates/pick', '/api/candidates/pick?q=made', ADMIN],
    ['/api/dashboard/summary', '/api/dashboard/summary', VIEWER],
  ] as const) {
    it(`${url}`, async () => {
      const res = await get(u, url);
      expect(res.status).toBe(200);
      expect(validateSchema(res.body, schemaOf(path).schema, spec)).toEqual([]);
    });
  }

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
