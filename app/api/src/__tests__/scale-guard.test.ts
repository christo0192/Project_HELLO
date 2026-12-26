/**
 * Scale guard (M026 root cause 1, fix point 2): the next unbatched read fails
 * here, in CI, and not in production.
 *
 * On 2026-11-04 the workspace passed about 390 candidates and the candidate
 * list and summary lost every score: one `.in()` over every candidate id built
 * a ~16 KB URL, Node's fetch (undici) rejected the echoed header
 * (UND_ERR_HEADERS_OVERFLOW), and the routes read the error as "no data".
 * PostgREST also cuts any response at 1000 rows without an error. Every check
 * the project ran used 26 candidates, so nothing saw either limit.
 *
 * This suite drives every route that reads over a list growing with the
 * workspace, against a workspace of 1,200 and of 5,000 candidates with
 * related rows in proportion (support/scale-workspace.ts), as admin and as
 * interviewer where the scope differs. The supabase double
 * (support/scale-db.ts) fails any `.in()` over ID_BATCH_SIZE (100) values
 * exactly as undici does, and truncates every response at 1000 rows.
 *
 * Each route must answer correctly with complete data, or fail closed with an
 * explicit error. Never silently partial: `expectNoSilentLimit` fails a test
 * whose route sent an oversized `.in()`, had a response cut by the row cap, or
 * stopped its own read at exactly the row cap with more rows left, even when
 * the route itself answered 200. A route that bounds a list on purpose answers
 * with a `truncated` flag, and its test asserts the flag.
 *
 * Every GET route of the app is either driven here (DRIVEN_ROUTES) or named
 * with the reason it is not (NOT_DRIVEN), and the suite ends by walking the
 * app's router stack: a new GET route fails CI until someone decides which.
 *
 * A read in a POST handler, a background loop or a route named in NOT_DRIVEN is
 * out of the walker's reach. So the suite also scans the API's source: an `.in()`
 * over a variable list fails CI unless it is a batch, or is named in
 * BOUNDED_LISTS with the reason it stays small.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { ID_BATCH_SIZE, POSTGREST_MAX_ROWS } from '../lib/id-batches.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { scaleDb as engine, UNDICI_OVERFLOW_ERROR, type RecordedQuery, type Row } from './support/scale-db.js';
import {
  CALENDAR_FROM, CALENDAR_TO, FAILURES_FROM, FUNNEL_FROM, FUNNEL_TO, SCALE_ADMIN_ID, SCALE_INTERVIEWER_ID,
  scaleIds, scaleIso, seedScaleRounds, seedScaleWorkspace, type ScaleRounds, type ScaleWorkspace,
} from './support/scale-workspace.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';

const admin: AuthUser = {
  id: SCALE_ADMIN_ID, email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin',
  orgId: 'org-0000-0000-0000-000000000001',
};
const interviewer: AuthUser = { ...admin, id: SCALE_INTERVIEWER_ID, email: 'interviewer@example.com', appRole: 'interviewer' };

const SIZES = [1200, 5000] as const;

/**
 * Explicit limits, so a busy CI runner cannot turn the guard flaky: vitest's
 * defaults are 5 s a test and 10 s a hook, and the 5,000-candidate cases work
 * through about 40k rows. A route that really hangs still fails, at the request
 * limit, which sits below the test limit so it reports as what it is.
 */
const TEST_TIMEOUT_MS = 60_000;
const HOOK_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 45_000;

function appFor(user: AuthUser) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) },
    auditSinkOverride: async () => {},
  });
}

/** Every path this suite really requested, for the inventory at the end. */
const requested = new Set<string>();

const get = (path: string, user: AuthUser) => {
  requested.add(path.split('?')[0]);
  return request(appFor(user)).get(path).set('Authorization', `Bearer ${JWT}`).timeout(REQUEST_TIMEOUT_MS);
};

const label = (q: RecordedQuery): string =>
  `${q.table}: ${q.inValues ? `in(${q.inValues.length} values)` : 'no in()'}, matched ${q.matched}, returned ${q.returned}`;

/**
 * The guard: no read went past the id batch size, none was cut by the row cap,
 * none stopped itself at the row cap with rows left, the double modelled every
 * call. `reportsCut` names the tables whose route states such a stop in its own
 * answer; the test must assert that flag.
 */
function expectNoSilentLimit(reportsCut: readonly string[] = []): void {
  expect(engine.unsupported, 'builder methods the test double does not model').toEqual([]);
  expect(engine.overflows().map(label), `reads over more than ${ID_BATCH_SIZE} ids (undici refuses past ~390)`).toEqual([]);
  expect(engine.truncations().map(label), `reads cut at ${POSTGREST_MAX_ROWS} rows with no error`).toEqual([]);
  expect(
    engine.selfCaps().filter((q) => !reportsCut.includes(q.table)).map(label),
    `reads that stop at exactly ${POSTGREST_MAX_ROWS} rows with more matched and no next page`,
  ).toEqual([]);
}

beforeEach(() => {
  engine.reset({ overflowAt: ID_BATCH_SIZE });
  // Every request here comes from one IP, and the suite sends more than the
  // limiter's 300 a minute. Each test starts with a full allowance, so a fast
  // machine is not answered 429 by a limit this suite is not about.
  setRateLimitStore(new MemoryRateLimitStore());
  // Rows a read's ORDER BY leaves tied come back in a different order per read,
  // as Postgres may answer them, so a paged read with no total order skips and
  // repeats rows here too.
  engine.scrambleTies = true;
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}, HOOK_TIMEOUT_MS);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
}, HOOK_TIMEOUT_MS);

/** The slice of a PostgREST builder the guard's self-checks call. */
interface Chain extends PromiseLike<{ data: unknown; error: unknown }> {
  select(columns: string): Chain;
  in(column: string, values: unknown[]): Chain;
  [method: string]: unknown;
}
const from = (table: string): Chain => engine.client.from(table) as Chain;

describe('the guard itself', () => {
  it('refuses an .in() over the batch size exactly as undici does, and records it', async () => {
    engine.tables.candidates = Array.from({ length: ID_BATCH_SIZE + 1 }, (_, i) => ({ id: scaleIds.candidate(i) }));
    const ids = engine.tables.candidates.map((r) => r.id);
    expect(await from('candidates').select('id').in('id', ids)).toMatchObject({ data: null, error: UNDICI_OVERFLOW_ERROR });
    const within = await from('candidates').select('id').in('id', ids.slice(0, ID_BATCH_SIZE));
    expect(within.data).toHaveLength(ID_BATCH_SIZE);
    expect(engine.overflows()).toHaveLength(1);
  });

  it('cuts a long response at 1000 rows with no error, and records the cut', async () => {
    engine.tables.candidates = Array.from({ length: POSTGREST_MAX_ROWS + 1 }, (_, i) => ({ id: scaleIds.candidate(i) }));
    const res = await from('candidates').select('id');
    expect(res.error).toBeNull();
    expect(res.data).toHaveLength(POSTGREST_MAX_ROWS);
    expect(engine.truncations()).toHaveLength(1);
  });

  it('records a builder method it does not model instead of ignoring it', () => {
    const q = from('candidates').select('id');
    expect(() => (q.textSearch as () => void)()).toThrow(/not modelled/);
    expect(engine.unsupported).toEqual(['candidates.textSearch']);
  });

  it('answers each page of an unordered read in its own order, so paging one skips and repeats rows', async () => {
    engine.tables.candidates = Array.from({ length: POSTGREST_MAX_ROWS * 2 }, (_, i) => ({ id: scaleIds.candidate(i) }));
    const readBoth = async (order: boolean): Promise<Set<unknown>> => {
      const seen = new Set<unknown>();
      for (const first of [0, POSTGREST_MAX_ROWS]) {
        const q = from('candidates').select('id');
        const paged = (order ? (q.order as (c: string) => Chain)('id') : q).range as (a: number, b: number) => PromiseLike<{ data: Row[] }>;
        for (const row of (await paged(first, first + POSTGREST_MAX_ROWS - 1)).data) seen.add(row.id);
      }
      return seen;
    };
    expect((await readBoth(false)).size).toBeLessThan(POSTGREST_MAX_ROWS * 2);
    expect((await readBoth(true)).size).toBe(POSTGREST_MAX_ROWS * 2);
  });

  describe('a read that stops itself at the row cap', () => {
    const page = (first: number) => (from('candidates').select('id').range as (a: number, b: number) => PromiseLike<unknown>)(first, first + POSTGREST_MAX_ROWS - 1);

    beforeEach(() => {
      engine.tables.candidates = Array.from({ length: POSTGREST_MAX_ROWS * 2 + 5 }, (_, i) => ({ id: scaleIds.candidate(i) }));
    });

    it('is recorded for .limit(1000), which the row cap itself never cuts', async () => {
      await (from('candidates').select('id').limit as (n: number) => PromiseLike<unknown>)(POSTGREST_MAX_ROWS);
      expect(engine.truncations()).toEqual([]);
      expect(engine.selfCaps()).toHaveLength(1);
    });

    it('is recorded for one .range(0, 999) that never reads the next page', async () => {
      await page(0);
      expect(engine.truncations()).toEqual([]);
      expect(engine.selfCaps()).toHaveLength(1);
    });

    it('is recorded when paging stops early, naming the last page read', async () => {
      await page(0);
      await page(POSTGREST_MAX_ROWS);
      expect(engine.selfCaps().map((q) => q.range)).toEqual([[POSTGREST_MAX_ROWS, POSTGREST_MAX_ROWS * 2 - 1]]);
    });

    it('is not recorded for a read paged to its short last page', async () => {
      for (const first of [0, POSTGREST_MAX_ROWS, POSTGREST_MAX_ROWS * 2]) await page(first);
      expect(engine.selfCaps()).toEqual([]);
    });

    it('is not recorded when the page holds everything that matched', async () => {
      engine.tables.candidates.length = POSTGREST_MAX_ROWS;
      await (from('candidates').select('id').limit as (n: number) => PromiseLike<unknown>)(POSTGREST_MAX_ROWS);
      expect(engine.selfCaps()).toEqual([]);
    });
  });
});

describe.each(SIZES)('a workspace of %i candidates', { timeout: TEST_TIMEOUT_MS }, (n) => {
  let ws: ScaleWorkspace;
  // Built once for the block. Each case gets its own copy after the top-level
  // beforeEach's engine.reset(), so nothing one case does reaches the next.
  let snapshot: Record<string, Row[]>;
  beforeAll(() => {
    snapshot = {};
    ws = seedScaleWorkspace(snapshot, n);
  }, HOOK_TIMEOUT_MS);
  beforeEach(() => {
    Object.assign(engine.tables, structuredClone(snapshot));
  }, HOOK_TIMEOUT_MS);

  describe('GET /api/candidates', () => {
    it('as admin: every candidate, with every score, resume state and dial count', async () => {
      const res = await get('/api/candidates', admin);
      expect(res.status).toBe(200);
      const body = res.body as Row[];
      expect(body).toHaveLength(n);
      expect(new Set(body.map((c) => c.id)).size).toBe(n);
      const scored = body.filter((c) => c.latest_score != null);
      expect(scored).toHaveLength(ws.latest.size);
      for (const c of scored) {
        const want = ws.latest.get(c.id as string)!;
        expect({ score: c.latest_score, recommendation: c.latest_recommendation }).toEqual(want);
      }
      expect(body.every((c) => c.resume_review === 'ready' && c.intake_type === 'resume_parsing')).toBe(true);
      expect(body.every((c) => c.ashby_job_status === 'enabled')).toBe(true);
      expect(body.every((c) => c.dial_count === 1)).toBe(true);
      expectNoSilentLimit();
    });

    it('as interviewer: every candidate, whoever owns them, complete (M056)', async () => {
      const res = await get('/api/candidates', interviewer);
      expect(res.status).toBe(200);
      const body = res.body as Row[];
      expect(body).toHaveLength(n);
      expect(new Set(body.map((c) => c.id)).size).toBe(n);
      expect(body.some((c) => !ws.owned.has(c.id as string))).toBe(true);
      expect(body.filter((c) => c.latest_score != null)).toHaveLength(ws.latest.size);
      expect(body.every((c) => c.dial_count === 1 && c.resume_review === 'ready')).toBe(true);
      expectNoSilentLimit();
    });
  });

  describe('GET /api/candidates/summary', () => {
    const expected = (ids: string[]) => {
      const dist = { advance: 0, hold: 0, reject: 0 } as Record<string, number>;
      let sum = 0;
      for (const id of ids) { const l = ws.latest.get(id)!; dist[l.recommendation] += 1; sum += l.score; }
      return { assessed_count: ids.length, average_score: Math.round((sum / ids.length) * 10) / 10, recommendation_distribution: dist };
    };

    it('as admin: counts every assessed candidate', async () => {
      const res = await get('/api/candidates/summary', admin);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expected([...ws.latest.keys()]));
      expectNoSilentLimit();
    });

    it('as interviewer: counts every assessed candidate, whoever owns them (M056)', async () => {
      const res = await get('/api/candidates/summary', interviewer);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expected([...ws.latest.keys()]));
      expectNoSilentLimit();
    });
  });

  describe('GET /api/candidates/scored', () => {
    // Every phone assessment of the workspace falls in October 2026 (scale-workspace.ts): one 31-day
    // window holds them all, past the row cap, with re-scores and R1 assessments among them.
    const window = 'from=2026-10-01&to=2026-10-31';
    const expected = (ids: string[]) => {
      const counts = { total: ids.length, advance: 0, hold: 0, reject: 0, none: 0, withheld: 0 } as Record<string, number>;
      for (const id of ids) counts[ws.latest.get(id)!.recommendation] += 1;
      return counts;
    };

    it('as admin: every candidate once, on its latest phone verdict; counts over the whole set, rows capped', async () => {
      const res = await get(`/api/candidates/scored?${window}&limit=100`, admin);
      expect(res.status).toBe(200);
      expect(res.body.counts).toEqual(expected([...ws.latest.keys()]));
      expect(res.body).toMatchObject({ matched: ws.latest.size, truncated: true });
      expect(res.body.rows).toHaveLength(100);
      expectNoSilentLimit();
    });

    it('as interviewer: every candidate, whoever owns them (M056)', async () => {
      const res = await get(`/api/candidates/scored?${window}&recommendation=advance`, interviewer);
      expect(res.status).toBe(200);
      expect(res.body.counts).toEqual(expected([...ws.latest.keys()]));
      expect(res.body.matched).toBe(res.body.counts.advance);
      expect((res.body.rows as Row[]).some((row) => !ws.owned.has(String(row.id)))).toBe(true);
      expectNoSilentLimit();
    });
  });

  describe('GET /api/notifications', () => {
    it('as admin: the newest 100 intents of the workspace, newest first', async () => {
      const res = await get('/api/notifications', admin);
      expect(res.status).toBe(200);
      expect((res.body.intents as Row[]).map((i) => i.id)).toEqual(ws.intentsNewestFirst.slice(0, 100).map((i) => i.id));
      expectNoSilentLimit();
    });

    it('as interviewer: the same newest 100, whoever owns the candidate, in one read (M056)', async () => {
      const res = await get('/api/notifications', interviewer);
      expect(res.status).toBe(200);
      expect((res.body.intents as Row[]).map((i) => i.id)).toEqual(ws.intentsNewestFirst.slice(0, 100).map((i) => i.id));
      expect((res.body.intents as Row[]).some((i) => !ws.owned.has(String(i.candidate_id)))).toBe(true);
      expect(engine.queries.filter((q) => q.table === 'notification_intents')).toHaveLength(1);
      expectNoSilentLimit();
    });

    it('as interviewer: a failed read fails the request, never an empty list', async () => {
      engine.failWhen = (q) => q.table === 'notification_intents';
      const res = await get('/api/notifications', interviewer);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body.intents).toBeUndefined();
    });
  });

  describe('GET /api/admin/sessions', () => {
    it('one page, most recently updated first, and it says more sessions exist', async () => {
      const res = await get('/api/admin/sessions', admin);
      expect(res.status).toBe(200);
      const rows = res.body.sessions as Row[];
      expect(rows).toHaveLength(100);
      expect(res.body.truncated).toBe(true);
      expect(new Set(rows.map((s) => s.id)).size).toBe(100);
      expect(rows[0].id).toBe(scaleIds.session(n - 1));
      expectNoSilentLimit();
    });

    it('a status filter pages the same way, and an empty answer is not called cut', async () => {
      const completed = await get('/api/admin/sessions?status=completed', admin);
      expect(completed.status).toBe(200);
      expect(completed.body.sessions).toHaveLength(100);
      expect(completed.body.truncated).toBe(true);
      expect((completed.body.sessions as Row[]).every((s) => s.status === 'completed')).toBe(true);
      const cancelled = await get('/api/admin/sessions?status=cancelled', admin);
      expect(cancelled.body).toEqual({ sessions: [], truncated: false });
      expectNoSilentLimit();
    });
  });

  describe('GET the funnel summary over a year', () => {
    const query = `?from=${FUNNEL_FROM}&to=${FUNNEL_TO}`;

    it.each([
      ['/api/funnel/summary', 'interviewer'],
      ['/api/admin/funnel/summary', 'admin'],
    ] as const)('%s as %s: totals over every rollup row in the window', async (path, who) => {
      const res = await get(`${path}${query}`, who === 'admin' ? admin : interviewer);
      expect(res.status).toBe(200);
      expect(res.body.totals.entered_parse).toBe(n);
      expect(res.body.totals.candidates_total).toBe(n);
      expect(res.body.series).toHaveLength(Math.min(n, 365));
      expect(res.body.meta.hr_tracking_configured).toBe(true);
      expectNoSilentLimit();
    });

    it('a rollup refresh committing between two page reads moves no total', async () => {
      // Each row its own count, so a row read twice and a row never read cannot cancel out.
      const rows = engine.tables.funnel_stage_daily;
      let want = 0;
      rows.forEach((r, k) => { r.entered_parse = k + 1; want += k + 1; });
      let refreshes = 0;
      engine.beforeExecute = (q) => {
        if (q.table !== 'funnel_stage_daily' || !q.range || q.range[0] === 0) return;
        // refresh_funnel_rollup deletes and reinserts: the same rows, all with new ids.
        refreshes += 1;
        rows.forEach((r, k) => { r.id = scaleIds.rollup(1_000_000 * refreshes + rows.length - k); });
      };
      const res = await get(`/api/funnel/summary${query}`, interviewer);
      expect(res.status).toBe(200);
      expect(refreshes, 'the summary read past one page').toBeGreaterThan(0);
      expect(res.body.totals.entered_parse).toBe(want);
      expectNoSilentLimit();
    });
  });

  describe('GET /api/admin/funnel/failures', () => {
    it('counts every failure in the window, or says plainly that it counted only the newest 1000', async () => {
      const res = await get(`/api/admin/funnel/failures?from=${FAILURES_FROM}&to=${FUNNEL_TO}`, admin);
      expect(res.status).toBe(200);
      const counted = (res.body.groups as Array<{ count: number }>).reduce((a, g) => a + g.count, 0);
      if (ws.failures >= POSTGREST_MAX_ROWS) {
        expect(res.body.truncated).toBe(true);
        expect(counted).toBe(POSTGREST_MAX_ROWS);
      } else {
        expect(res.body.truncated).toBe(false);
        expect(counted).toBe(ws.failures);
      }
      // The route stops its own read at 1000 and reports it in `truncated`, asserted above.
      expectNoSilentLimit(['v_funnel_failures']);
    });
  });

  describe('GET Ashby Mission Control lists: one page, and a stated cut', () => {
    // The page calls /workflows with no limit, so 50 is what an operator sees.
    it.each([
      ['as the page asks, with no limit', '', 50],
      ['at the largest page', '?limit=200', 200],
    ])('workflows %s: the newest rows, each with its session status and evidence hold, and truncated', async (_how, query, size) => {
      const res = await get(`/api/integrations/ashby/mission-control/workflows${query}`, interviewer);
      expect(res.status).toBe(200);
      const rows = res.body.workflows as Row[];
      expect(rows).toHaveLength(size);
      expect(res.body.truncated).toBe(true);
      expect(rows[0].applicationLinkId).toBe(scaleIds.link(n - 1));
      for (const row of rows) {
        const i = Number(String(row.applicationLinkId).slice(-12));
        expect(row.sessionStatus, `link ${i}`).toBe(i % 3 === 0 ? 'completed' : 'expired');
        expect(row.heldForEvidence, `link ${i}`).toBe(ws.heldForEvidence(i));
      }
      expectNoSilentLimit();
    });

    it('workflows when one batch of session statuses fails: only that batch is unknown, and the list stands', async () => {
      engine.failWhen = (q) => q.table === 'call_sessions' && (q.inValues ?? []).includes(scaleIds.session(n - 1));
      const res = await get('/api/integrations/ashby/mission-control/workflows?limit=200', interviewer);
      expect(res.status).toBe(200);
      const rows = res.body.workflows as Row[];
      expect(rows).toHaveLength(200);
      rows.forEach((row, at) => {
        const i = Number(String(row.applicationLinkId).slice(-12));
        expect(row.sessionId, `link ${i}`).toBe(scaleIds.session(i));
        expect(row.sessionStatus, `link ${i}`).toBe(at < ID_BATCH_SIZE ? null : i % 3 === 0 ? 'completed' : 'expired');
        expect(row.heldForEvidence, `link ${i}`).toBe(ws.heldForEvidence(i));
      });
      expectNoSilentLimit();
    });

    it('mappings at the default page: cut, and it says so', async () => {
      const res = await get('/api/integrations/ashby/mission-control/mappings', interviewer);
      expect(res.status).toBe(200);
      expect(res.body.mappings).toHaveLength(50);
      expect(res.body.truncated).toBe(true);
      expect(new Set(res.body.mappedJobIds as string[]).size).toBe(ws.mappings);
      expectNoSilentLimit();
    });

    it('mappings as the page asks, at the largest page: every live one, or a stated cut naming every mapped job', async () => {
      const res = await get('/api/integrations/ashby/mission-control/mappings?limit=200', interviewer);
      expect(res.status).toBe(200);
      expect(res.body.mappings).toHaveLength(Math.min(ws.mappings, 200));
      expect(res.body.truncated).toBe(ws.mappings > 200);
      if (ws.mappings > 200) {
        expect(new Set(res.body.mappedJobIds as string[])).toEqual(new Set(Array.from({ length: ws.mappings }, (_, m) => `job_${m}`)));
      } else {
        expect(res.body).not.toHaveProperty('mappedJobIds');
      }
      expectNoSilentLimit();
    });

    it('a cut mapping list names every live job past the row cap too, and no deleted one', async () => {
      const table = engine.tables.ashby_job_mappings;
      for (let m = ws.mappings; m < POSTGREST_MAX_ROWS + 5; m += 1) {
        table.push({ ...table[0], id: scaleIds.mapping(m), external_job_id: `job_${m}` });
      }
      table.push({ ...table[0], id: scaleIds.mapping(999_999), external_job_id: 'job_deleted', archived_at: scaleIso(0) });
      const res = await get('/api/integrations/ashby/mission-control/mappings?limit=200', interviewer);
      expect(res.status).toBe(200);
      expect(new Set(res.body.mappedJobIds as string[]).size).toBe(POSTGREST_MAX_ROWS + 5);
      expect(res.body.mappedJobIds).not.toContain('job_deleted');
      expectNoSilentLimit();
    });

    it('fails the cut mapping list, never one that offers a mapped job as free, when the job read fails', async () => {
      engine.failWhen = (q) => q.table === 'ashby_job_mappings' && q.range !== null;
      const res = await get('/api/integrations/ashby/mission-control/mappings', interviewer);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ ok: false, error: 'mission_control_read_error' });
    });
  });

  // 0171: the views follow review marks (the marks path production uses), and fall back to the read
  // before 0171 (by settled R1 status) when the read that carries the marks fails. Every case runs on both:
  // on the marks path each round whose R1 status settled is marked reviewed, so the views hold the same
  // rounds, and the fallback is reached by failing every read that carries a mark.
  describe.each(['marks', 'fallback'] as const)('GET /api/interview-rounds [%s path]', (path) => {
    const PAGE = 50;
    let rounds: ScaleRounds;

    beforeEach(() => {
      rounds = seedScaleRounds(engine.tables, n);
      if (path === 'marks') {
        engine.tables.r1_review_marks = (engine.tables.interview_rounds as Row[])
          .filter((round) => ['advanced', 'rejected', 'pending_reject_cancelled'].includes(String(round.status_write)))
          .map((round) => ({ round_id: round.id, attempt_session_id: null, reviewed_by: 'user-scale', reviewed_at: '2026-12-10T09:00:00.000Z' }));
      } else {
        engine.failWhen = (q) => q.select?.includes('r1_review_marks') ?? false;
      }
    }, HOOK_TIMEOUT_MS);

    /** Every page of a view, in order. */
    async function walk(query: string, user: AuthUser): Promise<{ ids: string[]; total: number }> {
      const ids: string[] = [];
      let total = 0;
      for (let page = 1; ; page += 1) {
        const res = await get(`/api/interview-rounds?${query}&page_size=${PAGE}&page=${page}`, user);
        expect(res.status).toBe(200);
        total = res.body.total as number;
        const rows = res.body.rounds as Row[];
        ids.push(...rows.map((row) => row.id as string));
        if (page * PAGE >= total) return { ids, total };
      }
    }

    it('as admin: the first page of To review is the oldest, with its true total, and every row complete', async () => {
      const res = await get('/api/interview-rounds', admin);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(rounds.toReview.length);
      const rows = res.body.rounds as Array<Row & { attempts: Row[] }>;
      expect(rows.map((row) => row.id)).toEqual(rounds.toReview.slice(0, 25));
      expect(rows.every((row) => row.attempts.length === 1 && (row.attempts[0].recording as Row).state === 'ready')).toBe(true);
      expectNoSilentLimit();
    });

    it('as admin: every view counts every round, past the row cap', async () => {
      expect(rounds.all.length).toBeGreaterThan(POSTGREST_MAX_ROWS);
      for (const [view, ids] of [['in-progress', rounds.inProgress], ['reviewed', rounds.reviewed], ['all', rounds.all]] as const) {
        const res = await get(`/api/interview-rounds?view=${view}`, admin);
        expect(res.status).toBe(200);
        expect(res.body.total, view).toBe(ids.length);
      }
      expectNoSilentLimit();
    });

    it('as interviewer: walks every page of every round, whoever owns the candidate, each once, in order (M056)', async () => {
      const { ids, total } = await walk('view=to-review', interviewer);
      expect(total).toBe(rounds.toReview.length);
      expect(ids).toEqual(rounds.toReview);
      expectNoSilentLimit();
    });

    it('as admin: paging from the newest never skips or repeats a round, however ties are answered', async () => {
      const { ids, total } = await walk('view=reviewed', admin);
      expect(total).toBe(rounds.reviewed.length);
      expect(ids).toEqual([...rounds.reviewed].reverse());
      expectNoSilentLimit();
    });

    describe('searched by name, which goes in a body and in no URL', () => {
      const search = (q: string, query: string, user: AuthUser) => request(appFor(user))
        .post(`/api/interview-rounds/search${query}`)
        .set('Authorization', `Bearer ${JWT}`)
        .timeout(REQUEST_TIMEOUT_MS)
        .send({ q });

      it('finds the last round its read of the view reaches, past the row cap', async () => {
        // Newest first, so the oldest round is the last row of the last page. The scan is every ranged read
        // of the rounds that answered (a search reads no count; the fallback's failed marks read is not one).
        const res = await search('Candidate 0', '?view=all', admin);
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(1);
        expect((res.body.rounds as Row[]).map((row) => row.id)).toEqual([rounds.all[0]]);
        expect(engine.queries.filter((q) => q.table === 'interview_rounds' && q.range !== null && !(path === 'fallback' && (q.select ?? '').includes('r1_review_marks'))).length)
          .toBe(Math.floor(rounds.all.length / POSTGREST_MAX_ROWS) + 1);
        expectNoSilentLimit();
      });

      it('as interviewer: counts and pages every round (M056)', async () => {
        const want = rounds.toReview;
        const first = await search('Candidate', `?page_size=${PAGE}`, interviewer);
        expect(first.body.total).toBe(want.length);
        expect((first.body.rounds as Row[]).map((row) => row.id)).toEqual(want.slice(0, PAGE));
        const second = await search('Candidate', `?page_size=${PAGE}&page=2`, interviewer);
        expect((second.body.rounds as Row[]).map((row) => row.id)).toEqual(want.slice(PAGE, PAGE * 2));
        expectNoSilentLimit();
      });

      it('as viewer: reads through the real app, whose guard refuses any other POST', async () => {
        const viewer: AuthUser = { ...admin, appRole: 'viewer' };
        expect((await search('Candidate 0', '?view=all', viewer)).status).toBe(200);
        const write = await request(appFor(viewer)).post(`/api/interview-rounds/${rounds.all[0]}/cancel`).set('Authorization', `Bearer ${JWT}`).send({});
        expect(write.status).toBe(403);
      });

      it('counts a round once when another is sent between two reads of the view', async () => {
        let sent = false;
        engine.beforeExecute = (q) => {
          if (sent || q.table !== 'interview_rounds' || q.range?.[0] !== POSTGREST_MAX_ROWS) return;
          sent = true;
          const table = engine.tables.interview_rounds;
          table.push({ ...table[0], id: scaleIds.round(999_999), created_at: '2099-01-01T00:00:00.000Z' });
        };
        const res = await search('Candidate', '?view=all', admin);
        expect(sent, 'the read went past one page').toBe(true);
        expect(res.body.total).toBe(rounds.all.length);
        expectNoSilentLimit();
      });

      it('fails, never a partial search, when a later read of the view fails', async () => {
        engine.failWhen = (q) => q.table === 'interview_rounds' && q.range?.[0] === POSTGREST_MAX_ROWS;
        const res = await search('Candidate', '?view=all', admin);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'service_unavailable' });
      });
    });

    it('costs the same few reads for any page, never one per round', async () => {
      // With the marks (0171): the page, a HEAD count of each other view, and one read of each table
      // behind the rows; the marks ride the round reads as an embed. The fallback costs what it did before
      // 0171, after the one failed page read that carried the marks.
      engine.queries.length = 0;
      const res = await get('/api/interview-rounds?view=all&page_size=50', admin);
      expect(res.status).toBe(200);
      expect(res.body.rounds).toHaveLength(50);
      const rows = ['call_sessions', 'interview_round_attempts', 'interview_round_consents', 'interview_round_recordings'];
      const reads = engine.queries.map((q) => q.table).sort();
      if (path === 'marks') {
        expect(Object.keys(res.body.counts).sort()).toEqual(['all', 'in-progress', 'reviewed', 'to-review']);
        expect(res.body.counts.all).toBe(res.body.total);
        expect(reads).toEqual([...rows, 'interview_rounds', 'interview_rounds', 'interview_rounds', 'interview_rounds']);
      } else {
        expect(res.body).not.toHaveProperty('counts');
        expect(reads).toEqual([...rows, ...Array(5).fill('interview_rounds')]);
      }
      expectNoSilentLimit();
    });

    it.each(['interview_round_attempts', 'interview_round_recordings', 'call_sessions', 'interview_round_consents'])(
      'fails the page, never a partial row, when %s fails',
      async (table) => {
        engine.failWhen = (q) => q.table === table;
        const res = await get('/api/interview-rounds', admin);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'service_unavailable' });
      },
    );
  });

  describe('GET /api/phone/calendar (30 days)', () => {
    it('every appointment shown carries its engagement and candidate, and a cut list says so', async () => {
      const res = await get(`/api/phone/calendar?from=${CALENDAR_FROM}&to=${CALENDAR_TO}`, interviewer);
      expect(res.status).toBe(200);
      const shown = Math.min(ws.appointments, 200);
      expect(res.body.count).toBe(shown);
      expect(res.body.truncated).toBe(ws.appointments > 200);
      for (const a of res.body.appointments as Array<Row & { candidate: Row | null }>) {
        const i = Number(String(a.id).slice(-12));
        expect(a.engagement_state, `appointment ${i}`).toBe('completed');
        expect(a.candidate?.id, `appointment ${i}`).toBe(scaleIds.candidate(i));
      }
      expectNoSilentLimit();
    });

    it.each(['phone_engagements', 'candidates'])('fails the request, never a partial calendar, when one batch of %s fails', async (table) => {
      let batches = 0;
      engine.failWhen = (q) => q.table === table && (batches += 1) === 2;
      const res = await get(`/api/phone/calendar?from=${CALENDAR_FROM}&to=${CALENDAR_TO}`, interviewer);
      expect(batches, 'the calendar read this table in at least two batches').toBeGreaterThanOrEqual(2);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ ok: false, error: 'phone_read_error' });
    });
  });

  // 0206 (bot calibration, behind CALIBRATION_PAGE): each list read is ONE database function that
  // filters, counts and pages in Postgres. calibration_rows clamps its page to 1..100 rows and
  // calibration_facets answers at most the 45 agreement x bot x ta cells; no table and no id list is
  // read into the API. The double answers both over one application per candidate of this workspace
  // (the interviewer owns the even ones, as everywhere here) and honours the page it is asked for, so
  // the walks prove the route reaches the last application with the true total while never asking
  // for more than one bounded page.
  describe('GET /api/calibration rows and facets: one function pages and counts in the database', () => {
    const MAX_PAGE = 100;
    const AGREEMENTS = ['agree', 'disagree', 'borderline', 'withdrawn', 'pending'] as const;
    const BOTS = ['advance', 'hold', 'reject'] as const;
    const TAS = ['accepted', 'rejected', 'pending'] as const;
    let calls: Array<{ name: string; args: Record<string, unknown> }>;

    /** The applications the function would see for this owner scope (null = every one). */
    const population = (ownerId: unknown): Row[] => Array.from({ length: n }, (_, i) => i)
      .filter((i) => ownerId === null || (ownerId === SCALE_INTERVIEWER_ID && i % 2 === 0))
      .map((i) => ({
        candidate_id: scaleIds.candidate(i), link_id: scaleIds.link(i),
        agreement: AGREEMENTS[i % AGREEMENTS.length], bot: BOTS[i % BOTS.length], ta: TAS[(i >> 1) % TAS.length],
      }));

    beforeEach(() => {
      vi.stubEnv('CALIBRATION_PAGE', 'on');
      vi.stubEnv('CANDIDATE_LIST_MODE', 'server');
      calls = [];
      engine.rpc = (name, raw) => {
        const args = raw as Record<string, unknown>;
        calls.push({ name, args });
        const rows = population(args.p_owner_id);
        if (name === 'calibration_rows') {
          // As 0206: limit least(greatest(coalesce(p_limit, 50), 1), 100), offset greatest(p_offset, 0).
          const limit = Math.min(Math.max(Number(args.p_limit ?? 50), 1), MAX_PAGE);
          const offset = Math.max(Number(args.p_offset ?? 0), 0);
          return { data: { total: rows.length, stale_rows: 0, rows: rows.slice(offset, offset + limit) }, error: null };
        }
        if (name === 'calibration_facets') {
          const cells = new Map<string, Row>();
          for (const r of rows) {
            const key = `${String(r.agreement)}|${String(r.bot)}|${String(r.ta)}`;
            const cell = cells.get(key) ?? { agreement: r.agreement, bot: r.bot, ta: r.ta, count: 0 };
            cell.count = Number(cell.count) + 1;
            cells.set(key, cell);
          }
          return { data: { total: rows.length, stale_rows: 0, by: [...cells.values()] }, error: null };
        }
        return { data: null, error: { message: `rpc ${name} is not stubbed`, details: '', hint: '', code: 'PGRST202' } };
      };
    }, HOOK_TIMEOUT_MS);

    /** Every page of the list, in order. */
    async function walk(user: AuthUser, pageSize?: number): Promise<{ ids: string[]; total: number }> {
      const ids: string[] = [];
      let total = 0;
      for (let page = 1; ; page += 1) {
        const size = pageSize === undefined ? '' : `&page_size=${pageSize}`;
        const res = await get(`/api/calibration/rows?page=${page}${size}`, user);
        expect(res.status).toBe(200);
        total = res.body.total as number;
        const rows = res.body.rows as Row[];
        expect(rows.length).toBeLessThanOrEqual(res.body.page_size as number);
        ids.push(...rows.map((row) => row.link_id as string));
        if (page * (res.body.page_size as number) >= total) return { ids, total };
      }
    }

    it('as admin: walks every page at the largest page size, each application once, with the true total', async () => {
      engine.queries.length = 0;
      const { ids, total } = await walk(admin, MAX_PAGE);
      expect(total).toBe(n);
      expect(ids).toEqual(Array.from({ length: n }, (_, i) => scaleIds.link(i)));
      expect(calls).toHaveLength(Math.ceil(n / MAX_PAGE));
      for (const { name, args } of calls) {
        expect(name).toBe('calibration_rows');
        expect(args.p_owner_id).toBeNull();
        expect(args.p_limit).toBe(MAX_PAGE);
      }
      expect(engine.queries, 'no table read: the function pages in the database').toEqual([]);
      expectNoSilentLimit();
    });

    it('as admin: every application exactly once, at the default page', async () => {
      const { ids, total } = await walk(admin);
      expect(total).toBe(n);
      expect(ids).toEqual(Array.from({ length: n }, (_, i) => scaleIds.link(i)));
      for (const { args } of calls) {
        expect(args.p_owner_id).toBeNull();
        expect(args.p_limit).toBeLessThanOrEqual(MAX_PAGE);
      }
      expectNoSilentLimit();
    });

    it.each([
      ['a page larger than the function answers', '?page_size=101'],
      ['a page past the bound', '?page=10001'],
    ])('refuses %s before any read', async (_what, query) => {
      const res = await get(`/api/calibration/rows${query}`, admin);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ ok: false, error: 'invalid_filter' });
      expect(calls).toEqual([]);
    });

    it.each(['/api/calibration/rows', '/api/calibration/facets'])('%s as interviewer: 403 before any read, the page is hidden from them (M056)', async (path) => {
      engine.queries.length = 0;
      const res = await get(path, interviewer);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ ok: false, error: 'forbidden' });
      expect(calls).toEqual([]);
      expect(engine.queries).toEqual([]);
    });

    it('facets as admin: one call, counts over every application, at most 45 cells', async () => {
      const expected = n;
      engine.queries.length = 0;
      const res = await get('/api/calibration/facets', admin);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(expected);
      const by = res.body.by as Array<{ count: number }>;
      expect(by.length).toBeLessThanOrEqual(AGREEMENTS.length * BOTS.length * TAS.length);
      expect(by.reduce((a, c) => a + c.count, 0)).toBe(expected);
      expect(calls.map((c) => c.name)).toEqual(['calibration_facets']);
      expect(engine.queries, 'no table read: the function counts in the database').toEqual([]);
      expectNoSilentLimit();
    });
  });
});

describe('GET the funnel summary when HR tracking was observed on one late mapping only', { timeout: TEST_TIMEOUT_MS }, () => {
  const summary = () => get(`/api/funnel/summary?from=${FUNNEL_FROM}&to=${FUNNEL_TO}`, interviewer);
  let ws: ScaleWorkspace;

  beforeEach(() => {
    ws = seedScaleWorkspace(engine.tables, 5000);
    for (const link of engine.tables.ashby_application_links) {
      link.stage_synced_at = null;
      link.external_stage_id = null;
    }
  });

  it('finds it past the 200th mapping, so the dashboard never says "Not tracked yet" over live tracking', async () => {
    const late = 230;
    expect(ws.mappings).toBeGreaterThan(late);
    const link = engine.tables.ashby_application_links.find((l) => l.job_mapping_id === scaleIds.mapping(late))!;
    link.stage_synced_at = scaleIso(late);
    link.external_stage_id = `stage_ref_${late}`;
    const res = await summary();
    expect(res.status).toBe(200);
    expect(res.body.meta.hr_tracking_configured).toBe(true);
    expectNoSilentLimit();
  });

  it('answers false only after asking about every mapping', async () => {
    const res = await summary();
    expect(res.status).toBe(200);
    expect(res.body.meta.hr_tracking_configured).toBe(false);
    const asked = engine.queries
      .filter((q) => q.table === 'ashby_application_links')
      .flatMap((q) => q.inValues ?? []);
    expect(new Set(asked).size).toBe(ws.mappings);
    expectNoSilentLimit();
  });
});

describe('GET Mission Control workflows when an evidence read reaches the row cap', { timeout: TEST_TIMEOUT_MS }, () => {
  it('reports every hold as unreadable (null), never as "not held", and keeps the list', async () => {
    seedScaleWorkspace(engine.tables, 1200);
    // Link 1199 is on the newest page and parked; give its session 1000 rescores.
    for (let k = 0; k < POSTGREST_MAX_ROWS; k += 1) {
      engine.tables.assessments.push({
        id: `ac000000-0000-4000-8000-${String(k).padStart(12, '0')}`, candidate_id: scaleIds.candidate(1199),
        session_id: scaleIds.session(1199), overall_score: 50, recommendation: 'hold', evidence_grade: 'decision',
        created_at: scaleIso(1199, k), source: 'phone',
      });
    }
    const res = await get('/api/integrations/ashby/mission-control/workflows?limit=200', interviewer);
    expect(res.status).toBe(200);
    const rows = res.body.workflows as Row[];
    expect(rows).toHaveLength(200);
    for (const row of rows) {
      const i = Number(String(row.applicationLinkId).slice(-12));
      // Only parked links are examined; a link that is not parked is not held.
      expect(row.heldForEvidence, `link ${i}`).toBe(i % 4 === 0 ? false : null);
      expect(typeof row.sessionStatus, `link ${i}`).toBe('string');
    }
    expect(engine.overflows()).toEqual([]);
  });
});

describe('GET /api/export/:candidateId/csv for a candidate with a long history', { timeout: TEST_TIMEOUT_MS }, () => {
  // Fifteen screening sessions of 80 turns: 1,200 transcript rows, past the row cap.
  const SESSIONS = 15;
  const TURNS = 80;
  const candidate = scaleIds.candidate(7);
  // Another owner's candidate, whose rows sit in the same tables.
  const someoneElse = scaleIds.candidate(8);
  const theirSessions = [900, 901, 902].map((s) => scaleIds.session(s));
  const theirAssessments = [900, 901, 902].map((s) => scaleIds.assessment(s));

  beforeEach(() => {
    engine.tables.candidates = [
      { id: candidate, owner_id: SCALE_INTERVIEWER_ID, status: 'screened' },
      { id: someoneElse, owner_id: SCALE_ADMIN_ID, status: 'screened' },
    ];
    engine.tables.assessments = [];
    engine.tables.call_sessions = [];
    engine.tables.transcript_turns = [];
    for (let s = 0; s < SESSIONS; s += 1) {
      const session = scaleIds.session(s);
      engine.tables.call_sessions.push({ id: session, candidate_id: candidate, created_at: scaleIso(s) });
      engine.tables.assessments.push({
        id: scaleIds.assessment(s), candidate_id: candidate, session_id: session, overall_score: 50 + s,
        recommendation: 'hold', created_at: scaleIso(s, 30), schema_version: 1,
      });
      // Stored newest turn first, so storage order cannot stand in for the read's ORDER BY.
      for (let k = TURNS - 1; k >= 0; k -= 1) {
        engine.tables.transcript_turns.push({
          session_id: session, turn_index: k, speaker: k % 2 === 0 ? 'bot' : 'candidate', text: `s${s} t${k}`, created_at: scaleIso(s, k),
        });
      }
    }
    theirSessions.forEach((session, s) => {
      engine.tables.call_sessions.push({ id: session, candidate_id: someoneElse, created_at: scaleIso(s) });
      engine.tables.assessments.push({
        id: theirAssessments[s], candidate_id: someoneElse, session_id: session, overall_score: 11,
        recommendation: 'reject', created_at: scaleIso(s, 30), schema_version: 1,
      });
      engine.tables.transcript_turns.push({ session_id: session, turn_index: 0, speaker: 'candidate', text: `their turn ${s}`, created_at: scaleIso(s) });
    });
  });

  const rowsOf = (csv: string, type: string) => csv.split('\r\n').filter((l) => l.startsWith(`${type},`));

  it.each([['admin', admin], ['the owning interviewer', interviewer]] as const)('as %s: nothing of any other candidate', async (_who, user) => {
    const res = await get(`/api/export/${candidate}/csv`, user);
    expect(res.status).toBe(200);
    expect(rowsOf(res.text, 'scorecard')).toHaveLength(SESSIONS);
    expect(rowsOf(res.text, 'transcript')).toHaveLength(SESSIONS * TURNS);
    for (const foreign of [someoneElse, ...theirSessions, ...theirAssessments, 'their turn']) {
      expect(res.text).not.toContain(foreign);
    }
  });

  it.each([['admin', admin], ['the owning interviewer', interviewer]] as const)('as %s: every scorecard and every transcript turn, in order', async (_who, user) => {
    const res = await get(`/api/export/${candidate}/csv`, user);
    expect(res.status).toBe(200);
    expect(rowsOf(res.text, 'scorecard')).toHaveLength(SESSIONS);
    const turns = rowsOf(res.text, 'transcript');
    expect(turns).toHaveLength(SESSIONS * TURNS);
    // Session order, then turn order: the first session's turns 0..79 come first.
    expect(turns[0]).toContain('s0 t0');
    expect(turns[TURNS - 1]).toContain(`s0 t${TURNS - 1}`);
    expect(turns.at(-1)).toContain(`s${SESSIONS - 1} t${TURNS - 1}`);
    expectNoSilentLimit();
  });

  it('orders the transcript by session created_at, not session uuid, across id batches, with the id breaking a tie', async () => {
    // Two id batches of sessions. A higher uuid is an OLDER session, so uuid
    // order is the reverse of created_at order; sessions 0 and 1 share a created_at.
    const count = ID_BATCH_SIZE + 20;
    engine.tables.call_sessions = [];
    engine.tables.transcript_turns = [];
    for (let s = 0; s < count; s += 1) {
      const session = scaleIds.session(s);
      engine.tables.call_sessions.push({ id: session, candidate_id: candidate, created_at: scaleIso(count - Math.max(s, 1)) });
      for (let k = 1; k >= 0; k -= 1) {
        engine.tables.transcript_turns.push({ session_id: session, turn_index: k, speaker: 'bot', text: `s${s} t${k}`, created_at: scaleIso(s, k) });
      }
    }

    const res = await get(`/api/export/${candidate}/csv`, admin);
    expect(res.status).toBe(200);
    const sessionAndTurn = rowsOf(res.text, 'transcript').map((line) => {
      const cells = line.split(',');
      return `${cells[3]} turn ${cells[5]}`;
    });
    const oldestFirst = [...Array.from({ length: count - 2 }, (_, i) => count - 1 - i), 0, 1];
    expect(sessionAndTurn).toEqual(oldestFirst.flatMap((s) => [`${scaleIds.session(s)} turn 0`, `${scaleIds.session(s)} turn 1`]));
    expectNoSilentLimit();
  });

  it('fails the export, rather than sending a CSV without its transcript, when a transcript read fails', async () => {
    engine.failWhen = (q) => q.table === 'transcript_turns';
    const res = await get(`/api/export/${candidate}/csv`, admin);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.text).not.toContain('scorecard,');
  });

  it('fails the export, rather than sending scorecards with no transcript, when the session read fails', async () => {
    engine.failWhen = (q) => q.table === 'call_sessions';
    const res = await get(`/api/export/${candidate}/csv`, admin);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.text).not.toContain('scorecard,');
  });

  it('fails the export when the scorecard read fails', async () => {
    engine.failWhen = (q) => q.table === 'assessments';
    const res = await get(`/api/export/${candidate}/csv`, admin);
    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});

// ── The inventory: a new GET route cannot skip the guard unnoticed ────────────

/** Routes above, each of which reads over a list that grows with the workspace. */
const DRIVEN_ROUTES = [
  '/api/admin/funnel/failures',
  '/api/admin/funnel/summary',
  '/api/admin/sessions',
  '/api/calibration/facets',
  '/api/calibration/rows',
  '/api/candidates',
  '/api/candidates/summary',
  '/api/candidates/scored',
  '/api/export/:candidateId/csv',
  '/api/funnel/summary',
  '/api/integrations/ashby/mission-control/mappings',
  '/api/integrations/ashby/mission-control/workflows',
  '/api/interview-rounds',
  '/api/notifications',
  '/api/phone/calendar',
];

const ONE_CANDIDATE = "bounded by one candidate's history, not the workspace";
const ONE_RECORD = 'reads one record, or one configuration singleton, by key';
const CLIENT_PAGED = "each request is one explicit .range() page at the client's offset";
const COUNTS_ONLY = 'head counts and one-row lookups, over constant lists of states and queue names';
const NO_DB_LIST = 'no read that grows with the workspace';
const STAFF_SIZED = 'grows with staff or configuration, not candidates';
const ASHBY_READ = 'a live Ashby read, walked and bounded by the probe; no database list';

/**
 * Every other GET route, and why this suite does not drive it. Add a route here
 * only with a reason that holds at 5,000 candidates: if it reads over a list
 * that grows with the workspace, drive it above instead.
 */
const NOT_DRIVEN: Record<string, string> = {
  '/api/admin/allowlist': STAFF_SIZED,
  '/api/admin/audit': CLIENT_PAGED,
  '/api/admin/funnel/candidates': CLIENT_PAGED,
  '/api/admin/livekit-usage': ONE_RECORD,
  '/api/admin/members': STAFF_SIZED,
  '/api/admin/quotas': STAFF_SIZED,
  '/api/admin/r1/recording-health': COUNTS_ONLY,
  '/api/admin/r1/settings': ONE_RECORD,
  '/api/admin/r1/usage': ONE_RECORD,
  '/api/appeals': ONE_CANDIDATE,
  // 0238 (M057 Bot knowledge): ONE SQL function per read, bounded in SQL (items at most 500, the table cap; a
  // history page at most 100; question groups over the last 30 days with at most 20 refs each); no id-list read.
  '/api/bot-knowledge/history': 'one SQL function; bounded in SQL (a page of at most 100 revisions by a keyset cursor); no id-list read',
  '/api/bot-knowledge/items': 'one SQL function; bounded in SQL (at most 500 items, the table cap); no id-list read',
  '/api/bot-knowledge/items/:id/history': 'one SQL function; bounded in SQL (one item, a page of at most 100 revisions); no id-list read',
  '/api/bot-knowledge/overview': 'one SQL function, for an admin with Sources on a second one (four counts over at most 30 open sources); bounded in SQL (one settings row, counts, the job mappings and pools); no id-list read',
  '/api/bot-knowledge/questions': 'one SQL function; bounded in SQL (last 30 days, groups by topic, at most 20 refs a group); no id-list read',
  '/api/bot-knowledge/questions/:id/words': 'one SQL function; bounded in SQL (one question by key, its words cut to 1,000 characters); no id-list read',
  // 0259 (M067 Sources): ONE SQL function per read. Company pages staff add by hand: at most 30 open; the list
  // carries counts and no texts; archived ones are added only when asked for.
  '/api/bot-knowledge/sources': 'one SQL function; at most 30 open sources by the cap in SQL (archived ones on request), counts only, no texts; no id-list read',
  '/api/bot-knowledge/sources/:id': 'one SQL function; one source by key (two versions of at most 60 sections, the last 10 events); no id-list read',
  // 0225 (candidate buckets): ONE SQL function per read, the limit inside it (a person's buckets 200, a bucket's
  // rows 500 and shares 50, a thread 300 messages, the bell 30 items); the candidate id and the login are keys;
  // no id-list read.
  '/api/bucket-notifications': 'one SQL function answers at most 30 items for the login; no id-list read',
  '/api/buckets': 'one SQL function answers at most 200 buckets for the login; no id-list read',
  '/api/buckets/:id': 'one SQL function answers one bucket: at most 500 rows and 50 shares, by key; no id-list read',
  '/api/buckets/:id/candidates/:candidateId/messages': 'one SQL function answers one thread, at most 300 messages, by key; no id-list read',
  '/api/buckets/for-candidate/:candidateId': 'one SQL function answers at most 100 + 100 buckets for one candidate and the login; no id-list read',
  // 0206 (bot calibration, 404 unless CALIBRATION_PAGE=on): ONE database function keyed by one
  // application link (calibration_detail): its stages, TA cards and notes, shaped at most 200, 500 and
  // 1,000 a link; no id-list read.
  '/api/calibration/applications/:linkId': "one application link of one candidate, by key: one SQL function, its cards and notes capped; no id-list read",
  // M059 TA-pending assistant: the summary counts with ONE list read (the Candidates list function, page size
  // 10, its total); a run is read from memory by key. No id-list read.
  '/api/ta-pending-agent': 'one Candidates list function read of 10 rows for its total; no id-list read',
  '/api/ta-pending-agent/runs/:id': 'one run of the caller from memory, by key; no database read',
  '/api/candidate-consent/template': ONE_RECORD,
  '/api/candidates/:id': ONE_CANDIDATE,
  // The Candidates page job filter: the non-archived Ashby job mappings, four fields each.
  '/api/candidates/ashby-jobs':
    'grows with Ashby mappings (configuration), not candidates; paged past the row cap and bounded at 5 pages with an explicit error, and no id-list read',
  '/api/candidates/:id/ashby-workflow': ONE_CANDIDATE,
  // 0216 (M050): one database function keyed by the candidate (their WhatsApp threads); no id-list read.
  '/api/candidates/:id/whatsapp': ONE_CANDIDATE,
  // M047: one candidate's one current review (a key read) and its criteria; the chunked reads are in lib/hiku/review/.
  '/api/candidates/:id/hiku-review': ONE_CANDIDATE,
  // M050: Meta's subscription handshake compares a token and echoes a challenge; it reads no data at all.
  '/api/integrations/whatsapp/webhook': 'a handshake: compares one token, echoes one value; no database read',
  // 0222 (M052 WhatsApp page, dark): each is ONE database function call that pages or bounds in SQL
  // (conversations and the invitable list at most 100 and 50 a page, questions 50 a page, approved
  // answers at most 200 active by a CHECK); no id list is read into the API and no `.in()` is sent.
  '/api/whatsapp/overview': 'one SQL function: switches, counts and the enabled jobs without an R1 stage (configuration); no id-list read',
  '/api/whatsapp/conversations': 'one SQL function pages in the database (at most 100 rows); no id-list read',
  '/api/whatsapp/conversations/:threadId': 'one conversation by key: one SQL function, its messages; no id-list read',
  '/api/whatsapp/conversations/:threadId/reply-state': 'one conversation by key: one SQL function answers whether a teammate may reply; no id-list read',
  '/api/whatsapp/staff-reply/settings': 'one SQL function: the control row (the switch and its version); no id-list read',
  '/api/whatsapp/questions': 'one SQL function pages in the database (50 a page); no id-list read',
  '/api/whatsapp/answers': 'one SQL function; at most 200 active answers (CHECK in the writer); no id-list read',
  '/api/whatsapp/lexy/eligible': 'one SQL function pages one job in the database (50 a page); no id-list read',
  // M045 S10 (404 unless CANDIDATE_LIST_MODE=server): each is ONE database function call (0187) that
  // filters, counts, orders and pages in Postgres over the list read model; no id list is read into the
  // API and no `.in()` is sent. A page answers at most 50 rows, the pick at most 50, the Dashboard's
  // recent rows 5; a read repair claims at most 50 dirty marks a batch for at most 150 ms.
  '/api/candidates/page': 'one SQL function pages in the database (at most 50 rows, no OFFSET past row 2,000); no id-list read',
  '/api/candidates/facets': 'one SQL function counts in the database (the incremental cube, or at most 50,001 search matches); counts only',
  '/api/candidates/review-next': 'one SQL function walks the list in the database and answers one id and a count; no id-list read',
  '/api/candidates/pick': 'one SQL function answers at most 50 rows by trigram search; no id-list read',
  '/api/dashboard/summary': 'one SQL function aggregates the cube in the database and answers counts and 5 rows; no id-list read',
  '/api/interview-rounds/review-next': "the R1 queue's own read of one 50-round page of the Not reviewed view (GET /api/interview-rounds); bounded by the page",
  // Structured Lexy bots (404 while R1_STRUCTURED_BUILDER is off). Bots and job attachments are staff-made
  // configuration, not candidates; every read below has its own hard cap, and every id list is read in slices of 100.
  '/api/r1-bots': 'grows with staff-made bots, not candidates: at most 500 bots (.limit(500), newest changed first, archived left out unless asked, an interviewer only their own); their versions and job counts read in slices of 100 ids',
  '/api/r1-bots/:id': 'one bot by key, its latest version by key and its live job count; no list read',
  '/api/r1-bots/:id/calibration': 'one bot: at most 200 past rounds (limit 1 to 200, CALIBRATION_MAX_ROWS), scoped to the candidates the user may see; their assessments, versions and facts read in slices of 100 / 20 ids',
  '/api/r1-bots/:id/history': "one bot: at most 51 versions (HISTORY_VERSION_LIMIT + 1) and 200 events (HISTORY_EVENT_LIMIT) since the bot's own creation time, and its attachments (.limit(1000)); no id-list read",
  '/api/r1-bots/:id/jobs': "one bot's live job attachments (.limit(500)); their live mappings read in slices of 100 job ids",
  '/api/r1-bots/job-options': 'grows with Ashby job mappings (configuration), not candidates: at most 500 live mappings (.limit(500)); their attachments and bot names read in slices of 100 ids',
  '/api/r1-bots/jobs/:externalJobId/booked': 'one SQL function (r1_bot_booked_count) answers three counts for one job; no list read',
  '/api/r1-bots/suggest': "one candidate's newest 50 Ashby application links (.limit(50)), then one bot and one version by key",
  '/api/candidates/:id/interview-rounds': ONE_CANDIDATE,
  '/api/candidates/:id/phone-attempts': ONE_CANDIDATE,
  '/api/candidates/:id/phone-cycles': ONE_CANDIDATE,
  // 0206 review S6: calibration_candidate reads one candidate's facts row and links, never the population;
  // at most 20 applications shaped.
  '/api/candidates/:id/ta-feedback': ONE_CANDIDATE,
  '/api/consent/:candidateId/status': ONE_CANDIDATE,
  '/api/consent/templates': STAFF_SIZED,
  // With include_export: one data subject. lib/dsar.ts reads transcript_turns by
  // a column that table does not have (0001_init.sql): a defect of its own, not of scale.
  '/api/dsar/:dsarId': ONE_CANDIDATE,
  '/api/dsar/candidate/:candidateId': ONE_CANDIDATE,
  '/api/dsar/legal-holds/:holdId': ONE_RECORD,
  '/api/dsar/legal-holds/check': ONE_RECORD,
  '/api/health': NO_DB_LIST,
  // M031 S5: each is ONE database function call (0140) that aggregates or pages in Postgres; no
  // id list is read into the API and no `.in()` is sent. The list answers at most 100 rows a page.
  '/api/impact/candidates': CLIENT_PAGED,
  '/api/impact/exclusions': 'grows with Ashby mappings (configuration), capped at 500 with an explicit truncated flag',
  '/api/impact/summary': 'one SQL function aggregates in the database and answers counts only; no id-list read',
  '/api/integrations/ashby/mission-control/access-check':
    'at most 51 enabled mappings and one link, then at most 24 live Ashby reads under one deadline (5 job plans, 5 stage lists, one history page per application)',
  '/api/integrations/ashby/mission-control/health': COUNTS_ONLY,
  '/api/integrations/ashby/mission-control/intake': ONE_RECORD,
  '/api/integrations/ashby/mission-control/jobs': ASHBY_READ,
  '/api/integrations/ashby/mission-control/jobs/:externalJobId/feedback-form': ASHBY_READ,
  '/api/integrations/ashby/mission-control/jobs/:externalJobId/stages': ASHBY_READ,
  '/api/integrations/ashby/mission-control/mappings/:id/scorecard-binding': ONE_RECORD,
  '/api/integrations/ashby/mission-control/progress/status':
    'one RPC (ashby_progress_overview) answering counts by status and code, and the last ten runs; no row list',
  // 0205: the TA feedback worker's status (admin): one RPC (ashby_ta_feedback_health) and the config.
  '/api/integrations/ashby/mission-control/ta-feedback/status':
    'one RPC (ashby_ta_feedback_health) answering counts by state, kind and code, and the last run; no row list',
  // 0208: the Calling rules (interviewer): one RPC (phone_routing_overview) answering the control
  // row, one row per live mapping with two counts each, and the running tests; plus the active
  // cold / warm agents (configuration, capped at 500). No candidate or link list leaves the database.
  '/api/integrations/ashby/mission-control/routing':
    'one RPC (phone_routing_overview): one row per mapping (configuration) with counts, and the active cold/warm agents capped at 500; no candidate list',
  '/api/integrations/ashby/mission-control/stage-catalog':
    'at most 51 enabled mappings, then the catalogue rows of their interview plans (stages, not candidates), capped at 501 with an explicit truncated flag',
  '/api/integrations/ashby/review/:applicationLinkId': ONE_CANDIDATE,
  '/api/integrations/ashby/review/:applicationLinkId/notes': ONE_CANDIDATE,
  '/api/integrations/ashby/review/:applicationLinkId/workflow': ONE_CANDIDATE,
  '/api/internal/phone/attempt/:attemptId/answered': ONE_RECORD,
  // M044 S02 (dark, 404 while R1_MEET_INTEGRITY is off): the Meet bookings that hold a bot and are not
  // over (bot_scheduled to in_call), at most 200 by start time; it grows with live calls, not candidates.
  '/api/internal/r1/integrity/v1/live': 'the live Meet bookings only (holding a bot, not over), at most 200 rows; then which of their bots stream (those bots, in id batches of 100, M044 A5)',
  '/api/interview-rounds/:id/recording': ONE_RECORD,
  // M044 S03 (staff, viewer+): one round's integrity observations; every read is keyed by the round, one
  // of its sessions or the bookings they were watched in, and the lists page past the row cap.
  '/api/interview-rounds/:id/integrity': "one round's integrity rows: each read is keyed by the round or one of its sessions, and the lists page past the row cap",
  '/api/interview-rounds/:id/integrity/flags/:flagId/frames/:n': ONE_RECORD,
  '/api/interview-rounds/:id/review': "one round and one candidate's sessions: each read is keyed by the round or a session, and the transcript and the log page past the row cap",
  '/api/interview-rounds/availability': ONE_RECORD,
  // M034 S05 (dark): one keyset page of the Meet bookings, at most 100 rows (a limit + 1 read), and
  // no id-list read; the detail is one booking by id.
  '/api/interview-rounds/meet-bookings': 'one keyset page of at most 100 bookings (a limit + 1 read), no id-list read',
  '/api/interview-rounds/meet-bookings/:id': ONE_RECORD,
  '/api/me': ONE_RECORD,
  '/api/notes': ONE_CANDIDATE,
  '/api/notes/rounds/:roundId': "one round of one candidate: read through that candidate's index, and paged past the row cap",
  '/api/notes/sessions/:sessionId': "one phone screening of one candidate: read through that candidate's index, and paged past the row cap",
  '/api/phone/calendar/slots': 'one IST day, capped at 400 live appointments with an explicit occupancy_truncated flag, and no id-list read',
  '/api/phone/engagements/:id': ONE_RECORD,
  '/api/phone/health': COUNTS_ONLY,
  // M045 S5a: one phone_due_gate read (the control singleton and at most one test gate row).
  '/api/phone/halt-state': ONE_RECORD,
  '/api/phone/suppressions/:candidateId': ONE_CANDIDATE,
  // M035 S06 (dark): Lexy's public booking link. The notice is the newest template (one read per
  // locale filter); the grid is ONE capacity RPC over the bounded booking window (the configured
  // horizon of days), answered as at most that many days of fixed slots.
  '/api/r1/book/consent-template': ONE_RECORD,
  '/api/r1/book/slots': 'one capacity RPC over the bounded booking window (at most the configured horizon of days), no list read',
  '/api/recordings/:sessionId/download': ONE_RECORD,
  '/api/recordings/attempts/:attemptId/download': ONE_RECORD,
  '/api/recordings/health': COUNTS_ONLY,
  '/api/roles': 'grows with roles, not candidates, and reads its mappings in batches of 100',
  '/api/roles/:id': ONE_RECORD,
  '/api/roles/:id/question-parts': 'one role, then one read of at most 100 rows: one per question of its template, which the schema caps at 100',
  '/api/roles/draft': ONE_RECORD,
  '/api/roles/draft/:id': ONE_RECORD,
  '/api/scorecards/metrics': STAFF_SIZED,
  '/api/scorecards/roles/:roleId/scorecard': ONE_RECORD,
  '/api/screening/:id': ONE_RECORD,
  '/api/status': NO_DB_LIST,
};

interface RouterLayer {
  name: string;
  route?: { path: unknown; methods: Record<string, boolean | undefined> };
  handle: { stack?: RouterLayer[] };
  regexp: RegExp & { fast_slash?: boolean };
}

/** The path an Express 4 `app.use('/x', router)` was mounted at, from its compiled regexp. */
function mountPathOf(layer: RouterLayer): string {
  if (layer.regexp.fast_slash) return '';
  const mount = layer.regexp.source
    .replace(String.raw`\/?(?=\/|$)`, '')
    .replace(/^\^/, '')
    .split(String.raw`\/`)
    .join('/');
  // A mount holding a parameter or a pattern would be misread, so refuse it.
  if (!/^[/\w-]+$/.test(mount)) throw new Error(`cannot read a mount path from ${String(layer.regexp)}`);
  return mount;
}

/** Every GET path `app` mounts, at any depth, without a trailing slash. */
function mountedGetRoutes(app: Express): string[] {
  const router = (app as unknown as { _router?: { stack: RouterLayer[] } })._router;
  // Express 4 keeps this private. A major upgrade fails here, loudly, not by finding no routes.
  if (!router) throw new Error('app._router is gone: teach mountedGetRoutes the new router stack');
  const walk = (stack: RouterLayer[], prefix: string): string[] => stack.flatMap((layer) => {
    if (layer.route) return layer.route.methods.get ? [`${prefix}${String(layer.route.path)}`.replace(/\/$/, '')] : [];
    if (layer.name === 'router' && layer.handle.stack) return walk(layer.handle.stack, prefix + mountPathOf(layer));
    return [];
  });
  return [...new Set(walk(router.stack, ''))].sort();
}

describe('the inventory of GET routes', () => {
  const classified = new Set([...DRIVEN_ROUTES, ...Object.keys(NOT_DRIVEN)]);

  it('finds a route added to any mounted router, and only GET routes', () => {
    const nested = express.Router();
    nested.get('/digest', (_req, res) => { res.end(); });
    nested.post('/digest', (_req, res) => { res.end(); });
    const app = express();
    app.use('/api/candidates', nested);
    app.get('/api/top', (_req, res) => { res.end(); });
    expect(mountedGetRoutes(app)).toEqual(['/api/candidates/digest', '/api/top']);
  });

  it('classifies every GET route the app mounts', () => {
    const mounted = mountedGetRoutes(appFor(admin));
    expect(mounted.length).toBeGreaterThan(DRIVEN_ROUTES.length);
    expect(
      mounted.filter((route) => !classified.has(route)),
      'a new GET route: drive it in this suite if it reads over a list that grows with the workspace, or add it to NOT_DRIVEN with the reason',
    ).toEqual([]);
  });

  it('lists no route the app no longer mounts', () => {
    const mounted = new Set(mountedGetRoutes(appFor(admin)));
    expect([...classified].filter((route) => !mounted.has(route))).toEqual([]);
  });

  it('never lists a route as both driven and not driven', () => {
    expect(DRIVEN_ROUTES.filter((route) => route in NOT_DRIVEN)).toEqual([]);
  });

  // Runs last, so it sees what the cases above really requested. Skipped by a
  // `-t` filter that selects only the inventory, which requests nothing.
  it('really drives every route it calls driven', () => {
    if (requested.size === 0) return;
    const undriven = DRIVEN_ROUTES.filter((route) => {
      const pattern = new RegExp(`^${route.replace(/:\w+/g, '[^/]+')}$`);
      return ![...requested].some((path) => pattern.test(path));
    });
    expect(undriven).toEqual([]);
  });
});

// ── The source scan: what the router walk cannot see ──────────────────────────

const UPPER_CASE_CONSTANT = /^[A-Z][A-Z0-9_]*$/;

const unwrapped = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isParenthesizedExpression(node) ? unwrapped(node.expression) : node;

/** `ids.slice(at, at + 100)`, or the same with a named batch size: never past ID_BATCH_SIZE. */
function isBatchSlice(node: ts.CallExpression, file: ts.SourceFile): boolean {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'slice') return false;
  const [start, end] = node.arguments;
  if (!start || !end || !ts.isBinaryExpression(end) || end.operatorToken.kind !== ts.SyntaxKind.PlusToken) return false;
  if (end.left.getText(file) !== start.getText(file)) return false;
  if (ts.isNumericLiteral(end.right)) return Number(end.right.text) <= ID_BATCH_SIZE;
  return ts.isIdentifier(end.right) && UPPER_CASE_CONSTANT.test(end.right.text);
}

/** Safe by its shape: a batch from chunkIds, a batch slice, or a list fixed in the code. */
function isBatchOrFixedList(value: ts.Expression, file: ts.SourceFile): boolean {
  const node = unwrapped(value);
  if (ts.isStringLiteralLike(node)) return true;
  if (ts.isIdentifier(node)) return node.text === 'chunk' || UPPER_CASE_CONSTANT.test(node.text);
  if (ts.isCallExpression(node)) return isBatchSlice(node, file);
  if (!ts.isArrayLiteralExpression(node)) return false;
  return node.elements.every((element) => (ts.isSpreadElement(element)
    ? isBatchOrFixedList(element.expression, file)
    : ts.isStringLiteralLike(element)));
}

/**
 * The value list of every PostgREST `in` filter in this source that is not safe
 * by its shape: `.in(column, values)`, `.filter(column, 'in', values)`,
 * `.not(column, 'in', values)` and `in.(${values})` in a filter string.
 * Parsed, not grepped, so a comment or a string cannot pass for a read, and a
 * read cannot hide across lines.
 */
function variableListReads(source: string): string[] {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const check = (values: ts.Expression | undefined): void => {
    if (values && !isBatchOrFixedList(values, file)) found.push(unwrapped(values).getText(file));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [, second, third] = node.arguments;
      if (method === 'in') check(second);
      else if ((method === 'filter' || method === 'not') && second && ts.isStringLiteralLike(second) && second.text === 'in') check(third);
    }
    if (ts.isTemplateExpression(node)) {
      let before = node.head.text;
      for (const span of node.templateSpans) {
        if (/\bin\.\($/.test(before)) check(span.expression);
        before = span.literal.text;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found.sort();
}

/**
 * Every read over a variable list that is not batched, and why that list stays
 * far under the ~390 ids where undici refuses it. `sites` is how many reads in
 * the file use that list, so a new read cannot slip in under an old name.
 *
 * Add a read here only with a reason that holds at 5,000 candidates. If its list
 * grows with the workspace, read it through chunkIds (lib/id-batches.ts) instead.
 */
const BOUNDED_LISTS: ReadonlyArray<{ file: string; values: string; sites: number; why: string }> = [
  { file: 'integrations/ashby-partner/store.ts', values: 'list', sites: 1, why: 'one mail address hashed under the current and the previous key, cut to 2 before the read' },
  { file: 'integrations/ashby/access-check.ts', values: '[...jobByMapping.keys()]', sites: 1, why: 'the enabled mappings the check read, at most MAPPING_READ_CAP (50) ids' },
  { file: 'integrations/ashby/runtime-health.ts', values: 'names', sites: 5, why: 'a copy of the constant ASHBY_QUEUE_NAMES' },
  // M047 pasted pictures: one message's pictures, checked to be at most HIKU_PICTURES_PER_MESSAGE (4) before the reads.
  { file: 'lib/hiku/picture-store.ts', values: 'wanted', sites: 3, why: "one message's pictures: at most 4 ids, refused before the read otherwise" },
  { file: 'lib/hiku/change-log.ts', values: '[...actions]', sites: 1, why: 'the action names counted for the daily Ashby write cap: a constant list of two' },
  { file: 'lib/hiku/change-log.ts', values: 'from', sites: 1, why: 'the open outcomes a completion may come from: one or two constant states' },
  { file: 'integrations/ashby/stage-catalog.ts', values: 'christyIds', sites: 1, why: 'the Christy stage ids of the enabled mappings read, at most MAPPING_READ_CAP (50)' },
  { file: 'integrations/ashby/stage-catalog.ts', values: 'jobIds', sites: 1, why: 'the AI Interview jobs of the enabled mappings read, at most MAPPING_READ_CAP (50)' },
  { file: 'integrations/ashby/stage-catalog.ts', values: 'planIds', sites: 1, why: 'the interview plans those Christy stages name, at most one per enabled mapping (50)' },
  { file: 'lib/attempt-consent-stage.ts', values: 'ids', sites: 2, why: "one candidate's call legs, and past the limit the read fails closed to unknown" },
  { file: 'lib/dsar.ts', values: 'sessionIds', sites: 1, why: "one data subject's sessions" },
  { file: 'lib/phone-runtime/read.ts', values: 'ids', sites: 1, why: 'one due pass, at most PHONE_RUNTIME_MAX_ROWS (200) candidates' },
  { file: 'lib/phone-runtime/read.ts', values: '[...input.onlyEngagementIds]', sites: 1, why: 'the booked call-backs due now, read with .limit(): the loop asks for PHONE_DUE_CALLBACK_WINDOW (50), and never more than PHONE_RUNTIME_MAX_ROWS (200)' },
  { file: 'lib/question-parts-store.ts', values: '[DERIVER_VERSION, ...PREVIOUS_DERIVER_VERSIONS]', sites: 1, why: 'the current deriver version and the fixed list of older ones (S27 K8): two values' },
  { file: 'lib/r1/queue.ts', values: '[...ids]', sites: 1, why: 'M045 S13: one page of a SQL search, at most R1_QUEUE_MAX_PAGE_SIZE (50) round ids' },
  // Structured Lexy bots: the send dialog's suggestion (GET /api/r1-bots/suggest).
  { file: 'lib/r1/structured/suggest.ts', values: 'jobIds', sites: 1, why: "the distinct jobs of one candidate's newest Ashby application links, read with .limit(50): at most 50 job ids" },
  // M035 S06 / 0153: the public booking match facts (one person's up to 200 applications) read
  // every `.in()` through chunkIds, so they are batches and need no entry here.
  // M044 S03: the staff integrity read, keyed by one round (lib/r1/meet/integrity/staff.ts).
  { file: 'lib/r1/meet/integrity/staff-store.ts', values: '[...bookingIds]', sites: 1, why: "the Meet bookings one round's attempts were watched in: one per attempt" },
  // M044 A5: the same attempts' health rows and post-call jobs (at most 3 tries each).
  { file: 'lib/r1/meet/integrity/staff-store.ts', values: '[...sessionIds]', sites: 2, why: "one round's attempts: a few starts" },
  { file: 'lib/r1/recording/meet-video-store.ts', values: '[...from]', sites: 1, why: 'the compare-and-set source states, a subset of the six video statuses' },
  // M052: the Lexy invite request's existence check, at most LEXY_INVITE_MAX_ITEMS (50) links.
  { file: 'routes/whatsapp-staff.ts', values: '[...linkIds]', sites: 1, why: 'one invite request, at most 50 application links (schema bound)' },
  { file: 'lib/r1/meet/integrity/jobs-store.ts', values: '[...from]', sites: 1, why: 'the post-call status source states, a subset of the five post-call statuses (M044 A4)' },
  { file: 'lib/r1/recording/summary.ts', values: 'roundIds', sites: 3, why: "one candidate's R1 rounds" },
  { file: 'lib/r1/review.ts', values: 'otherSessions', sites: 1, why: "one round's attempts: a few starts, less the deciding one" },
  { file: 'lib/r1/review.ts', values: 'phoneSessionIds', sites: 1, why: "one candidate's phone sessions" },
  { file: 'lib/r1/review.ts', values: 'sessionIds', sites: 1, why: "one round's attempts: a few starts, so the log uses its session index" },
  { file: 'lib/recording/sweeper.ts', values: 'sessionIds', sites: 1, why: 'one pass, at most ATTEMPT_LINK_PASS_LIMIT (10) attempts' },
  { file: 'routes/candidates.ts', values: 'engagementIds', sites: 2, why: "one candidate's engagements: their rescreen cycles" },
  { file: 'routes/candidates.ts', values: 'ids', sites: 1, why: "one candidate's sessions" },
  { file: 'routes/candidates.ts', values: 'list', sites: 2, why: "one candidate's sessions, in a filter string" },
  { file: 'routes/candidates.ts', values: 'sessionIds', sites: 3, why: "one candidate's sessions, or the sessions of one page of their attempts" },
  { file: 'routes/scorecards.ts', values: 'libIds', sites: 1, why: 'one request body, at most SCORECARD_MAX_METRICS (20)' },
];

function apiSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : apiSourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('the scan of the API source for reads over a variable list', { timeout: TEST_TIMEOUT_MS }, () => {
  it('finds them on any path and across lines, and passes batches and fixed lists', () => {
    const source = [
      "await db.from('t').select('id').in('candidate_id', allIds);",
      "const later = q",
      "  .in(",
      "    'id',",
      "    ownedIds as string[],",
      "  );",
      "await db.from('t').select('id').or(`a.in.(${list}),b.eq.1`);",
      "await db.from('t').select('id').not('x', 'in', excluded);",
      "await db.from('t').select('id').in('w', ids.slice(0, 5000)).in('v', ids.slice(at, at + 5000)).in('u', [...allIds]);",
      // None of these is a read over a variable list.
      "// .in('id', inAComment)",
      "const text = \".in('id', inAString)\";",
      "await db.from('t').select('id').in('id', chunk).in('status', ['a', 'b']).in('state', [...LIVE_STATES]);",
      "await db.from('t').select('id').in('kind', KINDS as never).in('y', ids.slice(at, at + 100)).in('z', ids.slice(at, at + BATCH));",
      "await db.from('t').select('id').not('x', 'in', '(a,b)').or(`a.eq.${value}`);",
    ].join('\n');
    expect(variableListReads(source)).toEqual([
      '[...allIds]', 'allIds', 'excluded', 'ids.slice(0, 5000)', 'ids.slice(at, at + 5000)', 'list', 'ownedIds',
    ]);
  });

  it('every one is a batch, a fixed list, or named in BOUNDED_LISTS, and nothing there has gone stale', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const sites: Record<string, number> = {};
    for (const path of apiSourceFiles(root)) {
      const name = relative(root, path).split(sep).join('/');
      for (const values of variableListReads(readFileSync(path, 'utf8'))) {
        const key = `${name}: ${values}`;
        sites[key] = (sites[key] ?? 0) + 1;
      }
    }
    const named = Object.fromEntries(BOUNDED_LISTS.map((b) => [`${b.file}: ${b.values}`, b.sites]));
    expect(sites, 'a new read over a variable list: read it through chunkIds (lib/id-batches.ts), or add it to BOUNDED_LISTS with the reason it stays small').toEqual(named);
  });
});
