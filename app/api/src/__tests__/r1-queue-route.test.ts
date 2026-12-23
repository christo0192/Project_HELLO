/**
 * GET /api/interview-rounds and POST /api/interview-rounds/search: the R1 queue, one server page at a time.
 *
 * What this pins is what the queue must never get wrong: who sees which round (the candidate-access
 * rule: every staff role pages through every candidate, M056), which view a round sits in, what an
 * appeal withholds and that a view cannot give it away, what a withdrawn consent says, that a failed
 * read fails the page rather than dropping rows, and that a search puts a candidate's name in no URL.
 * Scale is driven in scale-guard.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

import { viewerReadOnly } from '../lib/rbac.js';
import { parseR1QueueQuery, readR1Queue } from '../lib/r1/queue.js';
import { r1Router } from '../routes/r1.js';
import { scaleDb as engine, type Row } from './support/scale-db.js';

const OWNER = '40000000-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-000000000001';
const pad = (i: number): string => String(i).padStart(12, '0');
const candidateId = (i: number): string => `10000000-0000-4000-8000-${pad(i)}`;
const roundId = (i: number): string => `20000000-0000-4000-8000-${pad(i)}`;
const sessionId = (i: number, start = 0): string => `30000000-0000-4000-8000-${pad(i * 10 + start)}`;
/** Round i was sent i days after 2026-10-01. */
const sentAt = (i: number): string => new Date(Date.UTC(2026, 9, 1 + i)).toISOString();
/** The views read a link's expiry against the real clock. */
const LINK_ALIVE = '2099-01-01T00:00:00.000Z';
const LINK_LAPSED = '2026-10-04T00:00:00.000Z';

/**
 * Which read the suites run on (0171, `describeBoth`): `marks`, the default path, where To review and
 * Reviewed follow a person's mark; `fallback`, the read before 0171 that a failed marks read falls back to,
 * where they follow the settled R1 status. On the marks path every round whose R1 status settled is also
 * marked reviewed, so one set of expectations holds on both.
 */
type QueuePath = 'marks' | 'fallback';
let PATH: QueuePath = 'fallback';
const SETTLED_STATUS = new Set(['advanced', 'rejected', 'pending_reject_cancelled']);

function addRound(i: number, over: Row = {}, candidateOver: Row = {}): void {
  (engine.tables.candidates ??= []).push({
    id: candidateId(i), owner_id: OWNER, name: `Candidate ${i}`, email: `c${i}@example.com`, decision_use_blocked_at: null, ...candidateOver,
  });
  const round = {
    id: roundId(i), candidate_id: candidateId(i), status: 'completed', expires_at: LINK_ALIVE, attempts_allowed: 2, attempts_counted: 1,
    recommendation: 'hold', overall: 58, status_write: 'hold_flag', pending_reject_until: null, consent_locale: 'en-IN',
    created_at: sentAt(i), created_by: OWNER, link_token_digest: 'd'.repeat(64), status_write_audit: { secret: 'SECRET-AUDIT' }, channel: 'browser', ...over,
  };
  (engine.tables.interview_rounds ??= []).push(round);
  if (PATH === 'marks' && SETTLED_STATUS.has(String(round.status_write))) {
    (engine.tables.r1_review_marks ??= []).push({ round_id: round.id, attempt_session_id: null, reviewed_by: OTHER, reviewed_at: '2026-12-10T09:00:00.000Z' });
  }
}

/** A suite run on both reads: the marks path production uses, and the fallback. */
function describeBoth(name: string, suite: () => void): void {
  describe.each(['marks', 'fallback'] as const)(`${name} [%s path]`, (path: QueuePath) => {
    beforeEach(() => {
      PATH = path;
      engine.failWhen = path === 'fallback' ? markRead : null;
    });
    afterEach(() => {
      PATH = 'fallback';
    });
    suite();
  });
}

function addAttempt(i: number, start = 0, over: Row = {}, session: Row = {}, recording: Row | null = {}): void {
  (engine.tables.interview_round_attempts ??= []).push({
    session_id: sessionId(i, start), round_id: roundId(i), attempt_number: start + 1, persona_id: 'p1_career_switcher', counted: true,
    outcome: 'complete', created_at: sentAt(i), nonce_digest: 'n'.repeat(64), ...over,
  });
  (engine.tables.call_sessions ??= []).push({
    id: sessionId(i, start), candidate_id: candidateId(i), interview_round_id: roundId(i), status: 'completed',
    ended_at: sentAt(i + 1), external_call_id: 'screening-secret-room', ...session,
  });
  if (recording === null) return;
  (engine.tables.interview_round_recordings ??= []).push({
    session_id: sessionId(i, start), round_id: roundId(i), status: 'ready', layout: 'combined', has_video: true, started_at_ms: 1_800_000_000_000,
    duration_ms: 1_500_000, camera_off_ms: 0, degraded_at_ms: null, degraded_reason: null, failure_reason: null,
    delete_after: '2027-02-01T00:00:00Z', delete_requested_at: null, delete_reason: null, deleted_at: null, updated_at: sentAt(i + 1),
    combined_key: 'r1/secret/key.mp4', combined_etag: 'SECRET-ETAG', upload_id: 'SECRET-UPLOAD', ...recording,
  });
}

type Role = 'admin' | 'interviewer' | 'viewer';

function appFor(role: Role, id = OWNER, active = true, guards: express.RequestHandler[] = []) {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { authUser: unknown }).authUser = { id, appRole: role, active };
    next();
  });
  app.use(...guards, express.json());
  app.use('/api', r1Router);
  return app;
}

const list = (query = '', role: Role = 'admin', id = OWNER, active = true) =>
  request(appFor(role, id, active)).get(`/api/interview-rounds${query}`);

/** A search: the text in the body, the rest as the list takes it. */
const find = (q: unknown, query = '', role: Role = 'admin', id = OWNER) =>
  request(appFor(role, id)).post(`/api/interview-rounds/search${query}`).send({ q });

const rowIds = (body: { rounds: Row[] }): unknown[] => body.rounds.map((round) => round.id);

/**
 * 0171: the views follow review marks, and fall back to the reads below (by settled R1 status) when the
 * marks read fails. Every suite before "review marks" pins that fallback, the queue as it was before
 * 0171, by failing each read that carries a mark; "review marks" lifts it.
 */
const markRead = (q: { select?: string }): boolean => q.select?.includes('r1_review_marks') ?? false;

beforeEach(() => {
  engine.reset({ overflowAt: 100 });
  engine.failWhen = markRead;
  engine.scrambleTies = true;
  engine.tables.interview_round_consents = [];
  vi.stubEnv('R1_ENABLED', 'true');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describeBoth('the views', () => {
  /** Every status_write the scorer can leave on a finished round (0122), one round each. */
  const OPEN = [null, 'human_review', 'hold_flag', 'flag_off', 'pending_reject', 'pending_reject_dropped', 'cas_lost', 'decision_blocked', 'round_not_final'];
  const SETTLED = ['advanced', 'rejected', 'pending_reject_cancelled'];

  it('opens on To review, oldest first: every finished round nobody has settled', async () => {
    OPEN.forEach((write, i) => addRound(i, { status_write: write }));
    SETTLED.forEach((write, i) => addRound(20 + i, { status_write: write }));
    addRound(30, { status: 'invited', status_write: null });
    addRound(31, { status: 'in_progress', status_write: null });
    addRound(32, { status: 'cancelled', status_write: null, attempts_counted: 0, recommendation: null, overall: null });
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ view: 'to-review', sort: 'oldest', page: 1, total: OPEN.length });
    expect(rowIds(res.body)).toEqual(OPEN.map((_write, i) => roundId(i)));
  });

  it('keeps a scored round in To review when its retake lapsed, and leaves out an unused link that lapsed', async () => {
    addRound(0, { status: 'expired', status_write: 'hold_flag' });
    addRound(1, { status: 'expired', status_write: null, attempts_counted: 0, recommendation: null, overall: null });
    addRound(2, { status: 'expired', status_write: 'advanced' });
    expect(rowIds((await list('?view=to-review')).body)).toEqual([roundId(0)]);
    expect(rowIds((await list('?view=reviewed')).body)).toEqual([roundId(2)]);
    expect((await list('?view=all')).body.total).toBe(3);
  });

  it('keeps a scored round in the queue when its retake was cancelled, and leaves out a link cancelled with nothing counted', async () => {
    addRound(0, { status: 'cancelled', status_write: 'hold_flag' });
    addRound(1, { status: 'cancelled', status_write: 'pending_reject_dropped', recommendation: 'reject', overall: 31 });
    addRound(2, { status: 'cancelled', status_write: 'advanced', recommendation: 'advance', overall: 81 });
    addRound(3, { status: 'cancelled', status_write: null, attempts_counted: 0, recommendation: null, overall: null });
    expect(rowIds((await list('?view=to-review')).body)).toEqual([roundId(0), roundId(1)]);
    expect(rowIds((await list('?view=reviewed')).body)).toEqual([roundId(2)]);
    expect((await list('?view=in-progress')).body.total).toBe(0);
    expect((await list('?view=all')).body.total).toBe(4);
  });

  describe('a link that has lapsed, whatever the status still says', () => {
    const IN_VIEW = ['to-review', 'in-progress', 'reviewed'] as const;

    /** Which of the three views hold each round. */
    async function viewsOf(): Promise<Record<string, unknown[]>> {
      const seen: Record<string, unknown[]> = {};
      for (const view of IN_VIEW) seen[view] = rowIds((await list(`?view=${view}&sort=oldest`)).body);
      return seen;
    }

    it('leaves In progress when nothing was counted, and stays only in All', async () => {
      addRound(0, { status: 'invited', status_write: null, attempts_counted: 0, recommendation: null, overall: null, expires_at: LINK_LAPSED });
      addRound(1, { status: 'in_progress', status_write: null, attempts_counted: 0, recommendation: null, overall: null, expires_at: LINK_LAPSED });
      addAttempt(1, 0, { counted: false, outcome: 'provider_error' }, { status: 'failed' }, null);
      expect(await viewsOf()).toEqual({ 'to-review': [], 'in-progress': [], reviewed: [] });
      expect((await list('?view=all')).body.total).toBe(2);
    });

    it.each(['invited', 'in_progress'])('brings a scored round whose retake lapsed back to To review, from %s', async (status) => {
      addRound(0, { status, status_write: 'hold_flag', expires_at: LINK_LAPSED });
      expect(await viewsOf()).toEqual({ 'to-review': [roundId(0)], 'in-progress': [], reviewed: [] });
    });

    it('brings back a round that was never scored, as it was before the retake', async () => {
      addRound(0, { status: 'invited', status_write: null, recommendation: null, overall: null, expires_at: LINK_LAPSED });
      expect(await viewsOf()).toEqual({ 'to-review': [roundId(0)], 'in-progress': [], reviewed: [] });
    });

    it('puts a settled round whose retake lapsed in Reviewed', async () => {
      addRound(0, { status: 'invited', status_write: 'advanced', expires_at: LINK_LAPSED });
      expect(await viewsOf()).toEqual({ 'to-review': [], 'in-progress': [], reviewed: [roundId(0)] });
    });

    it('keeps a round with a live link in In progress, with its older result', async () => {
      addRound(0, { status: 'invited', status_write: 'hold_flag' });
      expect(await viewsOf()).toEqual({ 'to-review': [], 'in-progress': [roundId(0)], reviewed: [] });
    });

    it('gives nothing away for a blocked candidate, once the link has lapsed too', async () => {
      addRound(0, { status: 'invited', status_write: 'hold_flag', expires_at: LINK_LAPSED }, { decision_use_blocked_at: '2026-11-03T00:00:00Z' });
      expect(await viewsOf()).toEqual({ 'to-review': [], 'in-progress': [], reviewed: [] });
      expect((await list('?view=all')).body.total).toBe(1);
    });

    it('leaves an interview that outlasted its link in All, where its attempt says it is running', async () => {
      addRound(0, { status: 'in_progress', status_write: null, attempts_counted: 0, recommendation: null, overall: null, expires_at: LINK_LAPSED });
      addAttempt(0, 0, { counted: false, outcome: null }, { status: 'in_progress', ended_at: null });
      expect(await viewsOf()).toEqual({ 'to-review': [], 'in-progress': [], reviewed: [] });
      expect((await list('?view=all')).body.rounds[0].attempts[0].in_progress).toBe(true);
    });

    it('takes the instant of expiry as lapsed, as the candidate routes do', async () => {
      addRound(0, { status: 'invited', status_write: null, attempts_counted: 0, expires_at: LINK_LAPSED });
      const actor = { id: OWNER, appRole: 'admin', active: true } as const;
      const inProgress = parseR1QueueQuery({ view: 'in-progress' })!;
      const at = async (ms: number) => {
        const result = await readR1Queue(engine.client as never, actor, inProgress, ms);
        return result.kind === 'ok' ? result.body.total : null;
      };
      expect(await at(Date.parse(LINK_LAPSED) - 1)).toBe(1);
      expect(await at(Date.parse(LINK_LAPSED))).toBe(0);
    });
  });

  it('Reviewed is the rounds a status write settled, newest first', async () => {
    SETTLED.forEach((write, i) => addRound(i, { status_write: write }));
    addRound(9, { status_write: 'flag_off' });
    const res = await list('?view=reviewed');
    expect(res.body).toMatchObject({ view: 'reviewed', sort: 'newest', total: 3 });
    expect(rowIds(res.body)).toEqual([roundId(2), roundId(1), roundId(0)]);
  });

  it('In progress is a link out or an interview running, even with a result from before a retake', async () => {
    addRound(0, { status: 'invited', status_write: 'hold_flag' });
    addRound(1, { status: 'in_progress', status_write: null });
    addRound(2);
    const res = await list('?view=in-progress');
    expect(res.body).toMatchObject({ view: 'in-progress', sort: 'newest', total: 2 });
    expect(rowIds(res.body)).toEqual([roundId(1), roundId(0)]);
  });

  it('All is every round, newest first', async () => {
    addRound(0);
    addRound(1, { status: 'cancelled', status_write: null });
    addRound(2, { status: 'invited', status_write: null });
    expect(rowIds((await list('?view=all')).body)).toEqual([roundId(2), roundId(1), roundId(0)]);
  });

  it('takes the sort it is asked for, in any view', async () => {
    addRound(0);
    addRound(1);
    expect(rowIds((await list('?sort=newest')).body)).toEqual([roundId(1), roundId(0)]);
    expect(rowIds((await list('?view=all&sort=oldest')).body)).toEqual([roundId(0), roundId(1)]);
  });

  it('hides a staff dry run by default, and marks it when asked for', async () => {
    addRound(0, { consent_locale: 'en-IN-x-staff' });
    addRound(1);
    for (const view of ['to-review', 'all']) {
      const res = await list(`?view=${view}`);
      expect(rowIds(res.body)).toEqual([roundId(1)]);
      expect(res.body.total).toBe(1);
    }
    const shown = await list('?view=all&dry_runs=include&sort=oldest');
    expect(shown.body.rounds.map((round: Row) => round.is_staff_dry_run)).toEqual([true, false]);
  });
});

describeBoth('who sees what', () => {
  beforeEach(() => {
    addRound(0, {}, { owner_id: OWNER });
    addRound(1, {}, { owner_id: OTHER });
    addRound(2, {}, { owner_id: null });
  });

  it.each(['admin', 'viewer'] as const)('%s sees every candidate', async (role) => {
    expect(rowIds((await list('', role, OTHER)).body)).toEqual([roundId(0), roundId(1), roundId(2)]);
  });

  it('an interviewer sees every candidate, whoever owns them and whoever sent the round (M056)', async () => {
    engine.tables.interview_rounds[0].created_by = OTHER;
    const res = await list('', 'interviewer', OWNER);
    expect(rowIds(res.body)).toEqual([roundId(0), roundId(1), roundId(2)]);
    expect(res.body.total).toBe(3);
    expect(res.body).toEqual((await list('', 'admin', OWNER)).body);
  });

  it('a search follows the same rule, and the count with it', async () => {
    const one = await find('Candidate 1', '', 'interviewer', OWNER);
    expect(rowIds(one.body)).toEqual([roundId(1)]);
    expect(one.body.total).toBe(1);
    const all = await find('Candidate', '', 'interviewer', OWNER);
    expect(rowIds(all.body)).toEqual([roundId(0), roundId(1), roundId(2)]);
    expect(all.body.total).toBe(3);
  });

  it('refuses an inactive user', async () => {
    const res = await list('', 'admin', OWNER, false);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'access_denied' });
  });
});

describeBoth('the search', () => {
  beforeEach(() => {
    addRound(0, {}, { name: 'Ava Example' });
    addRound(1, {}, { name: 'Bela 100% Example' });
    addRound(2, {}, { name: 'Bela Example' });
    addRound(3, {}, { name: null });
  });

  it('finds a part of the name, in any case, across the view', async () => {
    expect(rowIds((await find('ava')).body)).toEqual([roundId(0)]);
    expect((await find('EXAMPLE')).body.total).toBe(3);
  });

  it('reads a wildcard as the character it is', async () => {
    expect(rowIds((await find('100%')).body)).toEqual([roundId(1)]);
    expect((await find('_ela')).body.total).toBe(0);
    expect((await find('a%e')).body.total).toBe(0);
    expect((await find('b*a')).body.total).toBe(0);
  });

  it('treats a blank search as no search', async () => {
    expect((await find('  ')).body.total).toBe(4);
  });

  it.each([[null], [7], [['ava']], [{ name: 'ava' }], ['x'.repeat(101)]])('refuses %j as a search', async (q) => {
    const res = await find(q);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_query' });
    expect(engine.queries).toEqual([]);
  });

  it('refuses a search with no text at all', async () => {
    const res = await request(appFor('admin')).post('/api/interview-rounds/search').send({});
    expect(res.status).toBe(400);
    expect(engine.queries).toEqual([]);
  });

  it('refuses a name in a URL, rather than answer the whole list as what was found', async () => {
    for (const res of [await list('?q=ava'), await find('ava', '?q=ava')]) {
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_query' });
    }
    expect(engine.queries).toEqual([]);
  });

  it('sorts and pages what it found, and answers the last page for a stale one', async () => {
    const first = await find('example', '?page_size=2&sort=newest');
    expect(first.body).toMatchObject({ page: 1, page_size: 2, total: 3, sort: 'newest' });
    expect(rowIds(first.body)).toEqual([roundId(2), roundId(1)]);
    expect(rowIds((await find('example', '?page_size=2&sort=newest&page=2')).body)).toEqual([roundId(0)]);
    const stale = await find('example', '?page_size=2&sort=newest&page=9');
    expect(stale.body).toMatchObject({ page: 2, total: 3 });
    expect(rowIds(stale.body)).toEqual([roundId(0)]);
    expect((await find('example', '?sort=score')).status).toBe(400);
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

  it('answers each row as the list does, uncached, with the sidebar\'s flag', async () => {
    addAttempt(0);
    const res = await find('ava');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.r1_deployed).toBe(true);
    expect(res.body.rounds[0]).toEqual((await list()).body.rounds.find((round: Row) => round.id === roundId(0)));
    expect(res.body.rounds[0].attempts).toHaveLength(1);
  });

  it.each(['interview_rounds', 'interview_round_attempts'])('answers 503, never what it had so far, when %s fails', async (table) => {
    addAttempt(0);
    engine.failWhen = (q) => q.table === table;
    const res = await find('ava');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'service_unavailable' });
  });

  it('puts the name in no URL, on a real supabase-js client', async () => {
    const urls: string[] = [];
    const heads: string[] = [];
    const client = createClient('https://project.invalid', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          // 0171: each view's count is a HEAD read, answered by its Content-Range.
          if ((init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'HEAD') {
            heads.push(url);
            return new Response(null, { status: 200, headers: { 'content-range': '*/1' } });
          }
          urls.push(url);
          const found = url.includes('/rest/v1/interview_rounds?')
            ? [{ id: roundId(0), candidate_id: candidateId(0), status: 'completed', created_at: sentAt(0), candidates: { name: 'Zoya Testcase', decision_use_blocked_at: null } }]
            : [];
          return new Response(JSON.stringify(found), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      },
    });
    const query = parseR1QueueQuery({ view: 'all' }, 'Zoya Testcase')!;
    const result = await readR1Queue(client as never, { id: OWNER, appRole: 'admin', active: true }, query);
    expect(result).toMatchObject({ kind: 'ok', body: { total: 1 } });
    expect(urls.filter((url) => url.includes('/rest/v1/interview_rounds?'))).toHaveLength(1);
    // 0171: a search reads no count (no count per keystroke) and says so with counts: null.
    expect(heads).toEqual([]);
    expect((result as { body: { counts?: unknown } }).body.counts).toBeNull();
    expect(urls.length).toBeGreaterThan(1);
    expect(urls.filter((url) => /zoya|testcase/i.test(decodeURIComponent(url)))).toEqual([]);
  });

  describe('for a viewer, behind the read-only guard', () => {
    const guarded = () => appFor('viewer', OTHER, true, [viewerReadOnly]);

    it('is allowed, because it only reads', async () => {
      const res = await request(guarded()).post('/api/interview-rounds/search?view=all').send({ q: 'ava' });
      expect(res.status).toBe(200);
      expect(rowIds(res.body)).toEqual([roundId(0)]);
    });

    it.each([
      '/api/interview-rounds',
      '/api/interview-rounds/search/',
      '/api/interview-rounds/search/more',
      '/api/INTERVIEW-ROUNDS/search',
      `/api/interview-rounds/${roundId(0)}/search`,
      `/api/interview-rounds/${roundId(0)}/cancel`,
    ])('opens no other POST: %s', async (path) => {
      expect((await request(guarded()).post(path).send({ q: 'ava' })).status).toBe(403);
    });

    it.each(['put', 'patch', 'delete'] as const)('opens no other verb on the path: %s', async (verb) => {
      expect((await request(guarded())[verb]('/api/interview-rounds/search').send({ q: 'ava' })).status).toBe(403);
    });
  });
});

describeBoth('paging', () => {
  beforeEach(() => {
    for (let i = 0; i < 30; i += 1) addRound(i);
  });

  it('answers one page of 25 and the total, and page 2 continues it', async () => {
    const first = await list();
    expect(first.body).toMatchObject({ page: 1, page_size: 25, total: 30 });
    expect(first.body.rounds).toHaveLength(25);
    const second = await list('?page=2');
    expect(second.body).toMatchObject({ page: 2, total: 30 });
    expect(rowIds(second.body)).toEqual([25, 26, 27, 28, 29].map(roundId));
  });

  it('keeps a stable order for rounds sent in the same instant', async () => {
    for (const round of engine.tables.interview_rounds) round.created_at = sentAt(0);
    const seen = new Set<unknown>();
    for (const page of [1, 2]) for (const id of rowIds((await list(`?page=${page}`)).body)) seen.add(id);
    expect(seen.size).toBe(30);
  });

  it('takes a smaller page, up to its limit', async () => {
    expect((await list('?page_size=5')).body.rounds).toHaveLength(5);
    expect((await list('?page_size=51')).status).toBe(400);
  });

  it.each(['?page=9', '?page=3'])('answers the last page, and says so, for %s: a stale link is not an error', async (query) => {
    const res = await list(query);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 2, total: 30 });
    expect(res.body.rounds).toHaveLength(5);
  });

  it('answers the last page for a page that starts exactly at the end, which PostgREST does not refuse', async () => {
    engine.tables.interview_rounds.length = 25;
    const res = await list('?page=2');
    expect(res.body).toMatchObject({ page: 1, total: 25 });
    expect(res.body.rounds).toHaveLength(25);
  });

  it('answers 503 when the count behind a stale page fails, rather than an empty page', async () => {
    engine.failWhen = (q) => q.table === 'interview_rounds' && q.range === null;
    const res = await list('?page=9');
    expect(res.status).toBe(503);
  });

  it('answers an empty first page for a page past the end of nothing', async () => {
    const res = await find('nobody', '?page=4');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, total: 0, rounds: [] });
  });

  it.each(['?page=0', '?page=-1', '?page=1.5', '?page=x', '?view=nope', '?sort=score', '?page_size=0', '?dry_runs=yes', '?view=all&view=to-review', '?q=a', '?q=a&q=b'])(
    'refuses %s',
    async (query) => {
      const res = await list(query);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_query' });
      expect(engine.queries).toEqual([]);
    },
  );
});

describeBoth('a row', () => {
  it('carries the candidate, the AI result and each attempt with its recording, in the order they started', async () => {
    addRound(0, { pending_reject_until: '2026-11-02T00:00:00Z', recommendation: 'reject', overall: 31, status_write: 'pending_reject' });
    addAttempt(0, 1, { attempt_number: 2, created_at: sentAt(2) }, { ended_at: sentAt(3) }, { status: 'partial' });
    addAttempt(0, 0, {}, {}, null);
    const { body } = await list();
    expect(body.rounds).toHaveLength(1);
    const [row] = body.rounds;
    expect(row).toMatchObject({
      id: roundId(0), candidate_id: candidateId(0), candidate_name: 'Candidate 0', status: 'completed', attempts_allowed: 2, attempts_counted: 1,
      recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-11-02T00:00:00Z',
      scores_withheld: false, is_staff_dry_run: false, created_at: sentAt(0), channel: 'browser',
    });
    expect(row.attempts.map((attempt: Row) => attempt.session_id)).toEqual([sessionId(0, 0), sessionId(0, 1)]);
    expect(row.attempts[0]).toMatchObject({
      attempt_number: 1, counted: true, outcome: 'complete', session_status: 'completed', ended_at: sentAt(1), in_progress: false, consent_withdrawn: false, recording: { state: 'none' },
    });
    expect(row.attempts[1].recording).toMatchObject({ state: 'partial', has_video: true, duration_ms: 1_500_000 });
  });

  // M034 S09 (the S10-R1 go-live blocker): the queue marks a Meet round "Via Meet", so the row says how the
  // candidate joins. Only the two closed words leave, and an appeal keeps it: it is no verdict.
  it('says how the candidate joins: meet for a Meet round, browser otherwise, and keeps it under an appeal', async () => {
    addRound(0, { channel: 'meet' });
    addRound(1);
    addRound(2, { channel: 'MEET' });
    addRound(3);
    delete engine.tables.interview_rounds[3].channel;
    addRound(4, { channel: 'meet' }, { decision_use_blocked_at: '2026-10-05T00:00:00Z' });
    const { body } = await list('?view=all&sort=oldest');
    expect(body.rounds.map((round: Row) => [round.id, round.channel])).toEqual([
      [roundId(0), 'meet'], [roundId(1), 'browser'], [roundId(2), 'browser'], [roundId(3), 'browser'], [roundId(4), 'meet'],
    ]);
    expect(body.rounds[4]).toMatchObject({ recommendation: null, overall: null, scores_withheld: true, channel: 'meet' });
  });

  it('asks PostgREST for channel, on a real supabase-js client', async () => {
    const selects: string[] = [];
    const client = createClient('https://project.invalid', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          const rounds = url.pathname.endsWith('/rest/v1/interview_rounds');
          if (rounds) selects.push(url.searchParams.get('select') ?? '');
          const found = rounds
            ? [{ id: roundId(0), candidate_id: candidateId(0), status: 'completed', created_at: sentAt(0), channel: 'meet', candidates: { name: 'Candidate 0', decision_use_blocked_at: null } }]
            : [];
          // The page read is counted, and PostgREST answers its count in Content-Range.
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (rounds) headers['content-range'] = '0-0/1';
          return new Response(JSON.stringify(found), { status: 200, headers });
        },
      },
    });
    const query = parseR1QueueQuery({ view: 'all' })!;
    const result = await readR1Queue(client as never, { id: OWNER, appRole: 'admin', active: true }, query);
    expect(result).toMatchObject({ kind: 'ok', body: { rounds: [{ id: roundId(0), channel: 'meet' }] } });
    // The row reads, not a head-only count of ids.
    const rowReads = selects.filter((select) => select.split(',').includes('status'));
    expect(rowReads.length).toBeGreaterThan(0);
    for (const select of rowReads) expect(select.split(',')).toContain('channel');
  });

  it('says an interview is still running, and a round with no attempt has none', async () => {
    addRound(0, { status: 'in_progress', status_write: null });
    addAttempt(0, 0, {}, { status: 'in_progress', ended_at: null });
    addRound(1, { status: 'invited', status_write: null });
    const { body } = await list('?view=in-progress&sort=oldest');
    expect(body.rounds[0].attempts[0]).toMatchObject({ in_progress: true, ended_at: null });
    expect(body.rounds[1].attempts).toEqual([]);
  });

  it('passes on no key, URL, room, digest, contact detail or audit row, and not the join itself', async () => {
    addRound(0);
    addAttempt(0);
    const res = await list();
    const text = JSON.stringify(res.body);
    for (const secret of ['SECRET', 'screening-secret-room', 'r1/secret', 'c0@example.com', 'link_token_digest', 'nonce_digest']) {
      expect(text).not.toContain(secret);
    }
    expect(res.body.rounds[0]).not.toHaveProperty('candidates');
    expect(res.body.rounds[0]).not.toHaveProperty('consent_locale');
  });

  it('is never cached', async () => {
    addRound(0);
    expect((await list()).headers['cache-control']).toBe('no-store');
  });

  it('reads a recording as deleted once consent is withdrawn, before the erase job has run', async () => {
    addRound(0);
    addAttempt(0);
    engine.tables.interview_round_consents = [{ round_id: roundId(0), withdrawn_at: sentAt(5), proof: { decision: 'withdrawn' } }];
    const { body } = await list();
    expect(body.rounds[0].attempts[0].recording).toMatchObject({ state: 'deleted', reason: 'consent_withdrawn', duration_ms: null });
    expect(body.rounds[0].attempts[0].consent_withdrawn).toBe(true);
  });

  it('says consent was withdrawn for an attempt that left no recording, which has nothing else to show it', async () => {
    addRound(0);
    addAttempt(0, 0, {}, {}, null);
    engine.tables.interview_round_consents = [{ round_id: roundId(0), withdrawn_at: sentAt(5), proof: { decision: 'withdrawn' } }];
    const { body } = await list();
    expect(body.rounds[0].attempts[0]).toMatchObject({ consent_withdrawn: true, recording: { state: 'none' } });
  });

  it('leaves a recording alone when a consent was only superseded', async () => {
    addRound(0);
    addAttempt(0);
    engine.tables.interview_round_consents = [{ round_id: roundId(0), withdrawn_at: sentAt(5), proof: { decision: 'superseded' } }];
    expect((await list()).body.rounds[0].attempts[0].recording.state).toBe('ready');
  });
});

describeBoth('while an appeal blocks decision use', () => {
  const BLOCKED = { decision_use_blocked_at: '2026-11-03T00:00:00Z' };

  it('withholds the result and everything that gives it away', async () => {
    addRound(0, { recommendation: 'reject', overall: 31, status_write: 'pending_reject', pending_reject_until: '2026-11-02T00:00:00Z' }, BLOCKED);
    const { body } = await list('?view=all');
    expect(body.rounds[0]).toMatchObject({ recommendation: null, overall: null, status_write: null, pending_reject_until: null, scores_withheld: true });
  });

  it('keeps the round in All and In progress, and out of To review and Reviewed, so a view cannot give the verdict away', async () => {
    addRound(0, { status_write: 'hold_flag' }, BLOCKED);
    addRound(1, { status_write: 'advanced' }, BLOCKED);
    addRound(2, { status: 'invited', status_write: null }, BLOCKED);
    expect((await list('?view=to-review')).body.total).toBe(0);
    expect((await list('?view=reviewed')).body.total).toBe(0);
    expect((await list('?view=all')).body.total).toBe(3);
    expect(rowIds((await list('?view=in-progress')).body)).toEqual([roundId(2)]);
  });
});

describe('GET /api/candidates/:id/interview-rounds', () => {
  const rounds = async (i: number) => (await request(appFor('admin')).get(`/api/candidates/${candidateId(i)}/interview-rounds`)).body.rounds as Row[];

  it('marks a staff dry run, and keeps the notice it was given to itself', async () => {
    addRound(0, { consent_locale: 'en-IN-x-staff' });
    addRound(1);
    expect((await rounds(0))[0]).toMatchObject({ id: roundId(0), is_staff_dry_run: true });
    expect((await rounds(1))[0]).toMatchObject({ id: roundId(1), is_staff_dry_run: false });
    expect((await rounds(0))[0]).not.toHaveProperty('consent_locale');
  });

  it('still marks it while an appeal withholds the result', async () => {
    addRound(0, { consent_locale: 'en-IN-x-staff' }, { decision_use_blocked_at: '2026-11-03T00:00:00Z' });
    expect((await rounds(0))[0]).toMatchObject({ recommendation: null, scores_withheld: true, is_staff_dry_run: true });
  });

  it('gives each attempt exactly what the queue gives it, so the two screens read a round alike', async () => {
    addRound(0);
    addAttempt(0, 0, {}, { started_at: sentAt(0) });
    addAttempt(0, 1, { counted: false, outcome: null }, { status: 'in_progress', ended_at: null }, null);
    const queued = (await list('?view=all')).body.rounds[0];
    const [round] = await rounds(0);
    expect(round.attempts).toEqual(queued.attempts);
    expect(round.attempts).toMatchObject([
      { session_status: 'completed', started_at: sentAt(0), ended_at: sentAt(1), in_progress: false, consent_withdrawn: false },
      { session_status: 'in_progress', ended_at: null, in_progress: true },
    ]);
  });

  it('reads a recording as deleted once consent is withdrawn, as the queue does', async () => {
    addRound(0);
    addAttempt(0);
    engine.tables.interview_round_consents = [{ round_id: roundId(0), withdrawn_at: sentAt(5), proof: { decision: 'withdrawn' } }];
    expect((await rounds(0))[0].attempts).toMatchObject([{ consent_withdrawn: true, recording: { state: 'deleted', reason: 'consent_withdrawn' } }]);
  });

  it.each(['interview_round_attempts', 'interview_round_recordings', 'call_sessions', 'interview_round_consents'])(
    'answers without attempts, never with half of them, when %s fails',
    async (table) => {
      addRound(0);
      addAttempt(0);
      engine.failWhen = (q) => q.table === table;
      const [round] = await rounds(0);
      expect(round).toMatchObject({ id: roundId(0) });
      expect(round).not.toHaveProperty('attempts');
    },
  );
});

describeBoth('a read that fails', () => {
  beforeEach(() => {
    addRound(0);
    addAttempt(0);
  });

  it.each(['interview_rounds', 'interview_round_attempts', 'interview_round_recordings', 'call_sessions', 'interview_round_consents'])(
    'answers 503, never a partial page, when %s fails',
    async (table) => {
      engine.failWhen = (q) => q.table === table;
      const res = await list();
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'service_unavailable' });
    },
  );

  it('answers 503, and the request ends, when the client throws', async () => {
    engine.throwWhen = (q) => q.table === 'interview_round_attempts';
    const res = await list();
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('postgres://');
  });
});

describeBoth('what the sidebar reads', () => {
  it('says whether this server runs R1', async () => {
    expect((await list('?view=all&page_size=1')).body.r1_deployed).toBe(true);
    vi.stubEnv('R1_ENABLED', 'false');
    expect((await list('?view=all&page_size=1')).body.r1_deployed).toBe(false);
  });

  it('answers for a viewer, who cannot read availability', async () => {
    addRound(0);
    const res = await list('?view=all&page_size=1&dry_runs=include', 'viewer', OTHER);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
  });
});

describeBoth('the result a row shows (owner 2026-11-26 / 2026-12-02, lib/r1/verdict.ts r1ShownVerdict)', () => {
  const ASSESSMENT = (i: number): string => `60000000-0000-4000-8000-${pad(i)}`;
  /** An assessments row as PostgREST answers R1_SHOWN_VERDICT_COLUMNS: the JSON paths under their aliases. */
  function addAssessment(i: number, over: Row): void {
    (engine.tables.assessments ??= []).push({
      id: ASSESSMENT(i), session_id: sessionId(i), recommendation: null, overall_score: 40,
      r1_outcome: 'scored', r1_scored_recommendation: 'reject', r1_valid: false, r1_gate_failures: ['latency_p95_exceeded'],
      r1_runs_agree: true, r1_qualifying_turns: 25, ...over,
    });
  }

  it('an older round whose verdict a failed check withheld shows it by display only; a short one says not enough role-play', async () => {
    addRound(0, { recommendation: null, overall: 40, status_write: 'human_review', assessment_id: ASSESSMENT(0) });
    addAssessment(0, {});
    addRound(1, { recommendation: null, overall: 42, status_write: 'human_review', assessment_id: ASSESSMENT(1) });
    addAssessment(1, { overall_score: 42, r1_qualifying_turns: 3, r1_gate_failures: ['too_few_candidate_turns'] });
    addRound(2, { recommendation: 'hold', overall: 50, status_write: 'hold_flag', assessment_id: ASSESSMENT(2) });
    addAssessment(2, { recommendation: 'hold', overall_score: 50, r1_scored_recommendation: 'hold' });
    addRound(3, { recommendation: null, overall: null, status_write: null });
    const res = await list('?view=all&sort=oldest');
    expect(res.status).toBe(200);
    const byId = new Map(res.body.rounds.map((round: Row) => [round.id, round]));
    expect((byId.get(roundId(0)) as Row).result).toMatchObject({ state: 'verdict', recommendation: 'reject', overall: 40, source: 'stored', has_warnings: true });
    // The round row itself is untouched: still no recommendation of its own.
    expect((byId.get(roundId(0)) as Row).recommendation).toBeNull();
    expect((byId.get(roundId(1)) as Row).result).toMatchObject({ state: 'not_enough_roleplay', qualifying_turns: 3, overall: null });
    expect((byId.get(roundId(2)) as Row).result).toMatchObject({ state: 'verdict', recommendation: 'hold', source: 'decided', has_warnings: true });
    expect((byId.get(roundId(3)) as Row).result).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('assessment_id');
  });

  it('a withheld round (an open appeal) reads no result', async () => {
    addRound(0, { recommendation: null, overall: 40, assessment_id: ASSESSMENT(0) }, { decision_use_blocked_at: '2026-11-01T00:00:00Z' });
    addAssessment(0, {});
    const res = await list('?view=all');
    expect(res.body.rounds[0]).toMatchObject({ scores_withheld: true, result: null });
  });

  it('the candidate\'s R1 tab carries the same result, and none while an appeal blocks decision use', async () => {
    addRound(0, { recommendation: null, overall: 40, status_write: 'human_review', assessment_id: ASSESSMENT(0) });
    addAssessment(0, {});
    const res = await request(appFor('admin')).get(`/api/candidates/${candidateId(0)}/interview-rounds`);
    expect(res.status).toBe(200);
    expect(res.body.rounds[0]).toMatchObject({ recommendation: null, result: { state: 'verdict', recommendation: 'reject', source: 'stored' } });
    expect(res.body.rounds[0]).not.toHaveProperty('assessment_id');
    engine.tables.candidates![0]!.decision_use_blocked_at = '2026-11-01T00:00:00Z';
    const blocked = await request(appFor('admin')).get(`/api/candidates/${candidateId(0)}/interview-rounds`);
    expect(blocked.body.rounds[0]).toMatchObject({ scores_withheld: true, recommendation: null });
    expect(blocked.body.rounds[0]).not.toHaveProperty('result');
  });
});

describe('review marks (0171): the views follow a person\'s mark', () => {
  const REVIEWER = '60000000-0000-4000-8000-000000000001';
  const markRound = (i: number, over: Row = {}): void => {
    (engine.tables.r1_review_marks ??= []).push({
      round_id: roundId(i), attempt_session_id: sessionId(i), reviewed_by: REVIEWER, reviewed_at: '2026-12-10T09:00:00.000Z', ...over,
    });
  };

  beforeEach(() => {
    engine.failWhen = null;
  });

  it('puts a finished round in Not reviewed until somebody marks it, whatever its R1 status says', async () => {
    addRound(0, { status_write: 'advanced' });
    addRound(1, { status_write: 'hold_flag' });
    addRound(2, { status_write: 'advanced' }); markRound(2);
    addRound(3, { status_write: null }); markRound(3);
    addRound(4, { status: 'expired', status_write: 'rejected' });
    addRound(5, { status: 'expired', status_write: null, attempts_counted: 0, recommendation: null, overall: null });
    addRound(6, { status: 'invited', status_write: null });
    expect(rowIds((await list('?view=to-review')).body)).toEqual([roundId(0), roundId(1), roundId(4)]);
    expect(rowIds((await list('?view=reviewed&sort=oldest')).body)).toEqual([roundId(2), roundId(3)]);
    expect(rowIds((await list('?view=in-progress')).body)).toEqual([roundId(6)]);
    expect((await list('?view=all')).body.total).toBe(7);
  });

  it('carries each row\'s mark, and every view\'s count for this person', async () => {
    addRound(0); markRound(0);
    addRound(1);
    addRound(2, { status: 'in_progress', status_write: null });
    addRound(3, {}, { owner_id: OTHER });
    const { body } = await list('?view=all&sort=oldest');
    expect(body.counts).toEqual({ 'to-review': 2, reviewed: 1, 'in-progress': 1, all: 4 });
    expect(body.rounds.map((round: Row) => round.review_mark)).toEqual([
      { reviewed_at: '2026-12-10T09:00:00.000Z', reviewed_by: REVIEWER }, null, null, null,
    ]);
    // An interviewer's counts are the same, the candidate somebody else owns included (M056).
    const theirs = await list('?view=all', 'interviewer', OWNER);
    expect(theirs.body.counts).toEqual({ 'to-review': 2, reviewed: 1, 'in-progress': 1, all: 4 });
  });

  it('keeps an appeal-blocked candidate out of both, so they are neither Reviewed nor Not reviewed', async () => {
    addRound(0, {}, { decision_use_blocked_at: '2026-11-03T00:00:00Z' });
    addRound(1, {}, { decision_use_blocked_at: '2026-11-03T00:00:00Z' }); markRound(1);
    const { body } = await list('?view=all');
    expect(body.counts).toEqual({ 'to-review': 0, reviewed: 0, 'in-progress': 0, all: 2 });
  });

  it('finds by name within a view that follows the marks', async () => {
    addRound(0); markRound(0);
    addRound(1);
    expect(rowIds((await find('Candidate 0', '?view=reviewed')).body)).toEqual([roundId(0)]);
    expect(rowIds((await find('Candidate 0', '?view=to-review')).body)).toEqual([]);
  });

  it('falls back to the reads before 0171 when the marks cannot be read: old views, no counts, no row marks', async () => {
    addRound(0, { status_write: 'advanced' }); markRound(0);
    addRound(1, { status_write: 'hold_flag' });
    engine.failWhen = markRead;
    const warn = vi.mocked(console.warn);
    const res = await list('?view=reviewed');
    expect(res.status).toBe(200);
    expect(rowIds(res.body)).toEqual([roundId(0)]);
    expect(res.body).not.toHaveProperty('counts');
    expect(res.body.rounds[0]).not.toHaveProperty('review_mark');
    expect(rowIds((await list('?view=to-review')).body)).toEqual([roundId(1)]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('r1_queue_marks_unavailable'))).toBe(true);
  });

  it('logs the fallback once per request', async () => {
    addRound(0);
    engine.failWhen = markRead;
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    await list();
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('r1_queue_marks_unavailable'))).toHaveLength(1);
  });

  it('reads three HEAD counts on a list (the page counts its own view) and none on a search', async () => {
    addRound(0); markRound(0);
    addRound(1);
    engine.queries.length = 0;
    const listed = await list('?view=to-review');
    expect(listed.body.counts).toEqual({ 'to-review': 1, 'in-progress': 0, reviewed: 1, all: 2 });
    const roundReads = engine.queries.filter((q) => q.table === 'interview_rounds');
    expect(roundReads.filter((q) => q.range === null)).toHaveLength(3);
    expect(roundReads.filter((q) => q.range !== null)).toHaveLength(1);
    engine.queries.length = 0;
    const found = await find('Candidate', '?view=all');
    expect(found.status).toBe(200);
    expect(found.body.counts).toBeNull();
    expect(engine.queries.filter((q) => q.table === 'interview_rounds' && q.range === null)).toEqual([]);
  });

  it('does not read the page again the old way when a read unrelated to the marks fails', async () => {
    addRound(0);
    addAttempt(0);
    engine.failWhen = (q) => q.table === 'interview_round_attempts';
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    engine.queries.length = 0;
    expect((await list()).status).toBe(503);
    expect(engine.queries.filter((q) => q.table === 'interview_rounds' && q.range !== null)).toHaveLength(1);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('r1_queue_marks_unavailable'))).toBe(false);
  });

  it('asks PostgREST for the marks as an embed, To review by its absence, on a real supabase-js client', async () => {
    const heads: string[] = [];
    const client = createClient('https://project.invalid', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if ((init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'HEAD') {
            heads.push(decodeURIComponent(url));
            return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
          }
          return new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'content-range': '*/0' } });
        },
      },
    });
    const result = await readR1Queue(client as never, { id: OWNER, appRole: 'admin', active: true }, parseR1QueueQuery({ view: 'all' })!);
    expect(result.kind).toBe('ok');
    expect(heads).toHaveLength(3);
    expect(heads.some((url) => url.includes('r1_review_marks=is.null'))).toBe(true);
    expect(heads.some((url) => url.includes('r1_review_marks!inner('))).toBe(true);
  });

  it('answers 503 only when the fallback fails too', async () => {
    addRound(0);
    engine.failWhen = (q) => q.table === 'interview_rounds';
    expect((await list()).status).toBe(503);
  });
});
