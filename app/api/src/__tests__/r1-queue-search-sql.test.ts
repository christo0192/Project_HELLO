/**
 * POST /api/interview-rounds/search with `R1_QUEUE_SEARCH_MODE=sql` (M045 S13, migration 0185).
 *
 * The search's candidates come from one call of `r1_queue_search` instead of a scan of the view. What
 * this pins:
 *   1. every search case of r1-queue-route.test.ts answers the same in this mode (the views on both
 *      review-mark paths, who sees what, dry runs, wildcards, case, paging, a stale page, the rows);
 *   2. the SQL answer is a superset (for case pairs in Unicode 15.1, Postgres 17's tables; newer pairs
 *      are matched by the scan only) and the exact JavaScript match is applied after it, so a name the
 *      SQL fold lets through but JavaScript does not is never found (U+0130, final sigma);
 *   3. a failed call reads the search the old way, and logs it once; more candidates than the bound
 *      fails the search (503), never a short answer;
 *   4. the name goes in no URL (the call's body only), on a real supabase-js client;
 *   5. the default (unset or unknown value) is the scan: no call is made.
 *
 * `r1_queue_search` is stood in for by `searchModel` below, written from the SQL of 0185 (the same
 * WHERE, order, fold and limit). The SQL itself is proven against the same expectations on real
 * Postgres by app/supabase/tests/m045_r1_reads_assert.sql.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { nameMatches, parseR1QueueQuery, readR1Queue } from '../lib/r1/queue.js';
import { r1Router } from '../routes/r1.js';
import { scaleDb as engine, type Row } from './support/scale-db.js';

const OWNER = '40000000-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-000000000001';
const pad = (i: number): string => String(i).padStart(12, '0');
const candidateId = (i: number): string => `10000000-0000-4000-8000-${pad(i)}`;
const roundId = (i: number): string => `20000000-0000-4000-8000-${pad(i)}`;
const sentAt = (i: number): string => new Date(Date.UTC(2026, 9, 1 + i)).toISOString();
const LINK_ALIVE = '2099-01-01T00:00:00.000Z';
const LINK_LAPSED = '2026-10-04T00:00:00.000Z';
const SETTLED = new Set(['advanced', 'rejected', 'pending_reject_cancelled']);

type QueuePath = 'marks' | 'fallback';
let PATH: QueuePath = 'marks';

function addRound(i: number, over: Row = {}, candidateOver: Row = {}): void {
  (engine.tables.candidates ??= []).push({
    id: candidateId(i), owner_id: OWNER, name: `Candidate ${i}`, decision_use_blocked_at: null, ...candidateOver,
  });
  const round = {
    id: roundId(i), candidate_id: candidateId(i), status: 'completed', expires_at: LINK_ALIVE, attempts_allowed: 2, attempts_counted: 1,
    recommendation: 'hold', overall: 58, status_write: 'hold_flag', pending_reject_until: null, consent_locale: 'en-IN',
    created_at: sentAt(i), channel: 'browser', ...over,
  };
  (engine.tables.interview_rounds ??= []).push(round);
  if (PATH === 'marks' && SETTLED.has(String(round.status_write))) {
    (engine.tables.r1_review_marks ??= []).push({ round_id: round.id, attempt_session_id: null, reviewed_by: OTHER, reviewed_at: '2026-12-10T09:00:00.000Z' });
  }
}

/** The SQL fold of 0185: Unicode simple lowercase, final sigma to sigma, U+0307 deleted. */
function sqlFold(text: string): string {
  return [...text].map((ch) => (ch === '\u0130' ? 'i' : ch.toLowerCase())).join('')
    .replace(/\u03c2/g, '\u03c3').replace(/\u0307/g, '');
}

/** `r1_queue_search` (0185), as its SQL reads, over the engine's tables. */
function searchModel(name: string, args: unknown): { data: unknown; error: unknown } {
  if (name !== 'r1_queue_search') return { data: null, error: { message: 'unknown', code: 'PGRST202' } };
  const a = args as Record<string, any>;
  const now = Date.parse(a.p_now);
  const candidates = new Map((engine.tables.candidates ?? []).map((c) => [c.id, c]));
  const marked = new Set((engine.tables.r1_review_marks ?? []).map((m) => m.round_id));
  const lapsed = (r: Row) => typeof r.expires_at === 'string' && Date.parse(r.expires_at) <= now;
  const open = (r: Row) => r.status === 'invited' || r.status === 'in_progress';
  const endedShort = (r: Row) => r.status === 'cancelled' || r.status === 'expired' || (open(r) && lapsed(r));
  const finished = (r: Row) => r.status === 'completed' || (Number(r.attempts_counted) > 0 && endedShort(r));
  const unsettled = (r: Row) => r.status_write == null || !SETTLED.has(String(r.status_write));
  const needle = sqlFold(a.p_search);
  const rows = (engine.tables.interview_rounds ?? []).filter((r) => {
    const c = candidates.get(r.candidate_id);
    if (!c) return false;
    if (!a.p_sees_all && c.owner_id !== a.p_owner_id) return false;
    if (!a.p_include_dry_runs && r.consent_locale === 'en-IN-x-staff') return false;
    if (a.p_view === 'in-progress' && !(open(r) && typeof r.expires_at === 'string' && Date.parse(r.expires_at) > now)) return false;
    if ((a.p_view === 'to-review' || a.p_view === 'reviewed') && c.decision_use_blocked_at != null) return false;
    if (a.p_marks && a.p_view === 'to-review' && !(finished(r) && !marked.has(r.id))) return false;
    if (a.p_marks && a.p_view === 'reviewed' && !(finished(r) && marked.has(r.id))) return false;
    if (!a.p_marks && a.p_view === 'to-review'
      && !((r.status === 'completed' && unsettled(r)) || (Number(r.attempts_counted) > 0 && unsettled(r) && endedShort(r)))) return false;
    if (!a.p_marks && a.p_view === 'reviewed' && !(finished(r) && SETTLED.has(String(r.status_write)))) return false;
    return typeof c.name === 'string' && sqlFold(c.name).includes(needle);
  }).sort((x, y) => {
    const t = Date.parse(String(x.created_at)) - Date.parse(String(y.created_at));
    if (t !== 0) return a.p_sort === 'oldest' ? t : -t;
    return String(x.id) < String(y.id) ? -1 : 1;
  }).slice(0, a.p_limit + 1);
  return {
    data: {
      rows: rows.slice(0, a.p_limit).map((r) => [r.id, candidates.get(r.candidate_id)!.name]),
      more: rows.length > a.p_limit,
    },
    error: null,
  };
}

function appFor(role: 'admin' | 'interviewer' | 'viewer', id = OWNER) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id, appRole: role, active: true };
    next();
  });
  app.use(express.json());
  app.use('/api', r1Router);
  return app;
}

const find = (q: unknown, query = '', role: 'admin' | 'interviewer' | 'viewer' = 'admin', id = OWNER) =>
  request(appFor(role, id)).post(`/api/interview-rounds/search${query}`).send({ q });
const rowIds = (body: { rounds: Row[] }): unknown[] => body.rounds.map((round) => round.id);
const markRead = (q: { select?: string }): boolean => q.select?.includes('r1_review_marks') ?? false;
const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

beforeEach(() => {
  engine.reset({ overflowAt: 100 });
  engine.scrambleTies = true;
  engine.tables.interview_round_consents = [];
  rpcCalls.length = 0;
  engine.rpc = (name, args) => {
    rpcCalls.push({ name, args: args as Record<string, unknown> });
    return searchModel(name, args);
  };
  PATH = 'marks';
  vi.stubEnv('R1_ENABLED', 'true');
  vi.stubEnv('R1_QUEUE_SEARCH_MODE', 'sql');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** On both reads: the marks path, and the fallback a failed marks read falls back to. */
function describeBoth(name: string, suite: () => void): void {
  describe.each(['marks', 'fallback'] as const)(`${name} [%s path]`, (path: QueuePath) => {
    beforeEach(() => {
      PATH = path;
      engine.failWhen = path === 'fallback' ? markRead : null;
      // The marks cannot be read: the call that reads them fails too, as it would in the database.
      if (path === 'fallback') {
        engine.rpc = (name, args) => {
          rpcCalls.push({ name, args: args as Record<string, unknown> });
          return (args as { p_marks?: unknown }).p_marks
            ? { data: null, error: { message: 'permission denied for table r1_review_marks', code: '42501' } }
            : searchModel(name, args);
        };
      }
    });
    suite();
  });
}

describeBoth('the search in SQL answers as the scan does', () => {
  it('finds a part of the name, in any case, across the view', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    addRound(1, {}, { name: 'Bela 100% Example' });
    addRound(2, {}, { name: 'Bela Example' });
    addRound(3, {}, { name: null });
    expect(rowIds((await find('ava')).body)).toEqual([roundId(0)]);
    expect((await find('EXAMPLE')).body.total).toBe(3);
    expect(rowIds((await find('100%')).body)).toEqual([roundId(1)]);
    expect((await find('_ela')).body.total).toBe(0);
    expect((await find('a%e')).body.total).toBe(0);
    expect((await find('b*a')).body.total).toBe(0);
    expect(rpcCalls.length).toBeGreaterThan(0);
  });

  it('sorts and pages what it found, and answers the last page for a stale one', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    addRound(1, {}, { name: 'Bela 100% Example' });
    addRound(2, {}, { name: 'Bela Example' });
    const first = await find('example', '?page_size=2&sort=newest');
    expect(first.body).toMatchObject({ page: 1, page_size: 2, total: 3, sort: 'newest' });
    expect(rowIds(first.body)).toEqual([roundId(2), roundId(1)]);
    expect(rowIds((await find('example', '?page_size=2&sort=newest&page=2')).body)).toEqual([roundId(0)]);
    const stale = await find('example', '?page_size=2&sort=newest&page=9');
    expect(stale.body).toMatchObject({ page: 2, total: 3 });
    expect(rowIds(stale.body)).toEqual([roundId(0)]);
    const none = await find('nobody', '?page=4');
    expect(none.body).toMatchObject({ page: 1, total: 0, rounds: [] });
  });

  it('holds only what its view holds: no dry run unless asked for, nothing a view would give away', async () => {
    addRound(4, { status: 'invited', status_write: null }, { name: 'Dee Sample' });
    addRound(5, { status_write: 'advanced' }, { name: 'Dee Sample' });
    addRound(6, { consent_locale: 'en-IN-x-staff' }, { name: 'Dee Sample' });
    addRound(7, { recommendation: 'reject', overall: 31 }, { name: 'Dee Sample', decision_use_blocked_at: '2026-11-03T00:00:00Z' });
    expect((await find('dee')).body.total).toBe(0);
    expect(rowIds((await find('dee', '?view=in-progress')).body)).toEqual([roundId(4)]);
    expect(rowIds((await find('dee', '?view=reviewed')).body)).toEqual([roundId(5)]);
    const all = await find('dee', '?view=all');
    expect(rowIds(all.body)).toEqual([roundId(7), roundId(5), roundId(4)]);
    expect(all.body.rounds[0]).toMatchObject({ recommendation: null, overall: null, scores_withheld: true });
    expect((await find('dee', '?view=all&dry_runs=include')).body.total).toBe(4);
  });

  it('follows the views through every lapsed, cancelled and settled case', async () => {
    const OPEN = [null, 'human_review', 'hold_flag', 'flag_off', 'pending_reject', 'pending_reject_dropped', 'cas_lost', 'decision_blocked', 'round_not_final'];
    OPEN.forEach((write, i) => addRound(i, { status_write: write }));
    ['advanced', 'rejected', 'pending_reject_cancelled'].forEach((write, i) => addRound(20 + i, { status_write: write }));
    addRound(30, { status: 'invited', status_write: null, attempts_counted: 0 });
    addRound(31, { status: 'in_progress', status_write: null, attempts_counted: 0 });
    addRound(32, { status: 'cancelled', status_write: null, attempts_counted: 0 });
    addRound(40, { status: 'expired', status_write: 'hold_flag' });
    addRound(41, { status: 'expired', status_write: null, attempts_counted: 0 });
    addRound(42, { status: 'expired', status_write: 'advanced' });
    addRound(50, { status: 'cancelled', status_write: 'hold_flag' });
    addRound(52, { status: 'cancelled', status_write: 'advanced' });
    addRound(60, { status: 'invited', status_write: null, attempts_counted: 0, expires_at: LINK_LAPSED });
    addRound(62, { status: 'invited', status_write: 'hold_flag', expires_at: LINK_LAPSED });
    addRound(64, { status: 'invited', status_write: null, expires_at: LINK_LAPSED });
    addRound(65, { status: 'invited', status_write: 'advanced', expires_at: LINK_LAPSED });
    addRound(66, { status: 'invited', status_write: 'hold_flag' });
    addRound(67, { status: 'invited', status_write: 'hold_flag', expires_at: LINK_LAPSED }, { decision_use_blocked_at: '2026-11-03T00:00:00Z' });
    const ids = (list: number[]) => list.map(roundId);
    expect(rowIds((await find('candidate', '?view=to-review&page_size=50')).body))
      .toEqual(ids([0, 1, 2, 3, 4, 5, 6, 7, 8, 40, 50, 62, 64]));
    expect(rowIds((await find('candidate', '?view=reviewed&sort=oldest&page_size=50')).body)).toEqual(ids([20, 21, 22, 42, 52, 65]));
    expect(rowIds((await find('candidate', '?view=in-progress&sort=oldest&page_size=50')).body)).toEqual(ids([30, 31, 66]));
    expect((await find('candidate', '?view=all&page_size=50')).body.total).toBe(26);
  });

  it('asks for every candidate for each staff role, whoever owns them (M056)', async () => {
    addRound(0, {}, { owner_id: OWNER });
    addRound(1, {}, { owner_id: OTHER });
    addRound(2, {}, { owner_id: null });
    expect(rowIds((await find('Candidate 1', '', 'interviewer', OWNER)).body)).toEqual([roundId(1)]);
    const all = await find('Candidate', '', 'interviewer', OWNER);
    expect([...rowIds(all.body)].sort()).toEqual([roundId(0), roundId(1), roundId(2)]);
    expect(rpcCalls.at(-1)!.args).toMatchObject({ p_sees_all: true, p_owner_id: null });
    expect((await find('Candidate', '', 'viewer', OTHER)).body.total).toBe(3);
    expect(rpcCalls.at(-1)!.args).toMatchObject({ p_sees_all: true, p_owner_id: null });
  });
});

describe('each row, and the reads', () => {
  it('answers each row exactly as the scan does, counts null', async () => {
    addRound(0, { channel: 'meet' }, { name: 'Ava Example' });
    addRound(1, {}, { name: 'Bela Example' });
    const sql = await find('example', '?view=all');
    vi.stubEnv('R1_QUEUE_SEARCH_MODE', 'scan');
    const scan = await find('example', '?view=all');
    expect(sql.status).toBe(200);
    expect(sql.body).toEqual(scan.body);
    expect(sql.body.counts).toBeNull();
  });

  it('reads the call and one page of rows, not the view page by page', async () => {
    for (let i = 0; i < 30; i += 1) addRound(i, {}, { name: i % 2 === 0 ? `Even ${i}` : `Odd ${i}` });
    engine.queries.length = 0;
    const res = await find('even', '?view=all&page_size=5');
    expect(res.body).toMatchObject({ total: 15, page: 1 });
    expect(res.body.rounds).toHaveLength(5);
    const roundReads = engine.queries.filter((q) => q.table === 'interview_rounds');
    expect(roundReads).toHaveLength(1);
    expect(roundReads[0]!.inValues).toHaveLength(5);
    expect(rpcCalls).toHaveLength(1);
  });

  it('applies the exact JavaScript match to the SQL superset: a fold-only match is not found', async () => {
    addRound(0, {}, { name: '\u0130pek Y\u0131lmaz' });
    addRound(1, {}, { name: '\u039f\u0394\u039f\u03a3 Test' });
    expect((await find('ipek')).body.total).toBe(0);
    expect((await find('i\u0307pek')).body.total).toBe(1);
    expect((await find('\u03bf\u03b4\u03bf\u03c3')).body.total).toBe(0);
    expect((await find('\u03bf\u03b4\u03bf\u03c2')).body.total).toBe(1);
  });

  it('drops a duplicate the call might answer, and a row without a usable id fails over to the scan', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    engine.rpc = () => ({ data: { rows: [[roundId(0), 'Ava Example'], [roundId(0), 'Ava Example']], more: false }, error: null });
    expect((await find('ava')).body.total).toBe(1);
    engine.rpc = () => ({ data: { rows: [[7, 'Ava Example']], more: false }, error: null });
    const res = await find('ava');
    expect(res.body.total).toBe(1);
    expect(engine.queries.some((q) => q.table === 'interview_rounds' && q.range !== null)).toBe(true);
  });
});

describe('when the call fails', () => {
  it('reads the search the old way, with the same answer, and logs it once', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    engine.rpc = () => ({ data: null, error: { message: 'function not found', code: 'PGRST202' } });
    const warn = vi.mocked(console.warn);
    const res = await find('ava');
    expect(res.status).toBe(200);
    expect(rowIds(res.body)).toEqual([roundId(0)]);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((line) => line.includes('r1_queue_search_rpc'))).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(/ava/i);
  });

  it('fails the search (503) when more candidates match than the bound, rather than answer short', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    engine.rpc = () => ({ data: { rows: [], more: true }, error: null });
    expect((await find('ava')).status).toBe(503);
  });

  it('answers 503 when the page\'s rows cannot be read, as the scan does', async () => {
    addRound(0, {}, { name: 'Ava Example' });
    engine.failWhen = (q) => q.table === 'interview_rounds';
    expect((await find('ava')).status).toBe(503);
  });
});

describe('the switch', () => {
  it.each([undefined, '', 'scan', 'SQLX', 'on'])('reads the view page by page (no call) with R1_QUEUE_SEARCH_MODE=%s', async (value) => {
    if (value === undefined) vi.stubEnv('R1_QUEUE_SEARCH_MODE', undefined as unknown as string);
    else vi.stubEnv('R1_QUEUE_SEARCH_MODE', value);
    addRound(0, {}, { name: 'Ava Example' });
    expect(rowIds((await find('ava')).body)).toEqual([roundId(0)]);
    expect(rpcCalls).toEqual([]);
  });

  it('takes " SQL " as sql (trimmed, any case)', async () => {
    vi.stubEnv('R1_QUEUE_SEARCH_MODE', ' SQL ');
    addRound(0, {}, { name: 'Ava Example' });
    await find('ava');
    expect(rpcCalls).toHaveLength(1);
  });
});

describe('the name in no URL, on a real supabase-js client', () => {
  it('sends the search in the call\'s body only', async () => {
    const urls: string[] = [];
    const bodies: string[] = [];
    const client = createClient('https://project.invalid', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          urls.push(url);
          if (typeof init?.body === 'string') bodies.push(init.body);
          if (url.includes('/rest/v1/rpc/r1_queue_search')) {
            return new Response(JSON.stringify({ rows: [[roundId(0), 'Zoya Testcase']], more: false }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const found = url.includes('/rest/v1/interview_rounds?')
            ? [{ id: roundId(0), candidate_id: candidateId(0), status: 'completed', created_at: sentAt(0), candidates: { name: 'Zoya Testcase', decision_use_blocked_at: null } }]
            : [];
          return new Response(JSON.stringify(found), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      },
    });
    const query = parseR1QueueQuery({ view: 'all' }, 'Zoya Testcase')!;
    const result = await readR1Queue(client as never, { id: OWNER, appRole: 'admin', active: true }, query);
    expect(result).toMatchObject({ kind: 'ok', body: { total: 1, counts: null } });
    expect(urls.some((url) => url.includes('/rest/v1/rpc/r1_queue_search'))).toBe(true);
    expect(urls.filter((url) => /zoya|testcase/i.test(decodeURIComponent(url)))).toEqual([]);
    expect(bodies.some((body) => body.includes('Zoya Testcase'))).toBe(true);
  });
});

describe('the match rule, against the pairs the SQL test checks', () => {
  // (name, search, SQL superset match, JavaScript match): app/supabase/tests/m045_r1_reads_assert.sql §3.
  const PAIRS: Array<[string, string, boolean, boolean]> = [
    ['Ava Example', 'ava', true, true],
    ['Bela 100% Example', 'EXAMPLE', true, true],
    ['Bela 100% Example', '100%', true, true],
    ['Bela 100% Example', '_ela', false, false],
    ['Bela 100% Example', 'a%e', false, false],
    ['Bela 100% Example', 'b*a', false, false],
    ['\u00c9MILE \u00dcnal', '\u00e9mile', true, true],
    ['\u00c9MILE \u00dcnal', '\u00dcNAL', true, true],
    ['\u00c9MILE \u00dcnal', 'emile', false, false],
    ['\u0130pek Y\u0131lmaz', 'ipek', true, false],
    ['\u0130pek Y\u0131lmaz', 'i\u0307pek', true, true],
    ['\u0130pek Y\u0131lmaz', '\u0130PEK', true, true],
    ['\u0130pek Y\u0131lmaz', 'y\u0131lmaz', true, true],
    ['\u039f\u0394\u039f\u03a3 Test', '\u03bf\u03b4\u03bf\u03c3', true, false],
    ['\u039f\u0394\u039f\u03a3 Test', '\u03bf\u03b4\u03bf\u03c2', true, true],
    ['\u039f\u0394\u039f\u03a3 Test', '\u03c3 test', true, false],
    ['Zo\u00eb Ng', 'zoe', false, false],
    ['Zo\u00eb Ng', 'zo\u00eb', true, true],
    ['ANANYA SHARMA', 'ananya sharma', true, true],
    ['ANANYA SHARMA', 'nya sh', true, true],
    // Georgian Mtavruli: a case pair since Unicode 11, inside Postgres 17's 15.1 tables (folds in SQL).
    ['\u1c90\u1c91\u1c92 Test', '\u10d0\u10d1\u10d2', true, true],
    ['\u0905\u0928\u0928\u094d\u092f\u093e \u0936\u0930\u094d\u092e\u093e', '\u0936\u0930\u094d\u092e\u093e', true, true],
  ];

  it.each(PAIRS)('%s / %s: SQL %s, JavaScript %s', (name, search, sql, js) => {
    expect(nameMatches(name, search)).toBe(js);
    expect(sqlFold(name).includes(sqlFold(search))).toBe(sql);
    // The superset: whatever JavaScript matches, the SQL fold matches.
    if (js) expect(sql).toBe(true);
  });

  /**
   * Case pairs Unicode added after 15.1 (16.0), in the BMP: uppercase letters whose lowercase JavaScript
   * knows on a newer ICU while Postgres 17 (Unicode 15.1) leaves them as they are. A search that needs
   * one to match is matched by the scan only (migration 0185, FOLD); the SQL assert pins U+A7CB.
   */
  const POST_UNICODE_15_1_UPPERCASE = new Set([0x1c89, 0xa7cb, 0xa7cc, 0xa7da, 0xa7dc]);

  it('the fold\'s map reconciles JavaScript\'s two full-case exceptions, given the same per-character tables', () => {
    // WHAT THIS PROVES, AND WHAT IT DOES NOT. `sqlFold` stands in for Postgres `lower()` with
    // JavaScript's own per-character `toLowerCase`, so this cannot test Postgres's case tables: it
    // proves only that, where the two engines' per-character (simple) mappings agree, the fold's own
    // map (U+03C2 to U+03C3, U+0307 dropped) turns every JavaScript match into a SQL match, despite
    // JavaScript's full mapping of U+0130 and of word-final sigma. Where the tables differ (the
    // post-15.1 pairs, excluded by name) it claims nothing; the real-SQL pairs live in
    // m045_r1_reads_assert.sql section 3.
    const missed: number[] = [];
    for (let c = 0; c <= 0xffff; c += 1) {
      if ((c >= 0xd800 && c <= 0xdfff) || POST_UNICODE_15_1_UPPERCASE.has(c)) continue;
      const ch = String.fromCharCode(c);
      for (const name of [`x${ch}`, `${ch}x`, `A${ch}${ch} `]) {
        const search = name.toLowerCase().slice(0, 2);
        if (nameMatches(name, search) && !sqlFold(name).includes(sqlFold(search))) missed.push(c);
      }
    }
    expect(missed).toEqual([]);
  }, 60_000);
});
