/**
 * GET /api/candidates/:id/hiku-review: Hiku's own review on the candidate page (M047).
 *
 * Real authorization behind the real gates of app.ts, in their order (sharedViewerGate, then viewerReadOnly, then
 * the route's requireRole), for an admin, an interviewer, a viewer, a shared view-only visitor and someone signed
 * out. The reads of the review go through lib/hiku/review/ (here a scripted loader and store); the candidate
 * visibility read is a recording fake. All people, ids and words are invented.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const db: { candidates: Row[] } = { candidates: [] };
const warn = vi.fn();
const script: { precheck: { code: string | null; latestAssessmentId: string | null; facts?: { exists: boolean; blocked: boolean; restricted: boolean } }; current: Row | null; reads: number; breakVisibility: boolean; breakReview: boolean } = {
  precheck: { code: null, latestAssessmentId: null },
  current: null,
  reads: 0,
  breakVisibility: false,
  breakReview: false,
};

function builder(table: string): unknown {
  const filters: ((r: Row) => boolean)[] = [];
  const b: Record<string, unknown> = {};
  const self = (fn: (...a: never[]) => void) => (...a: never[]) => { fn(...a); return b; };
  b.select = self(() => undefined);
  b.eq = self((c: string, v: unknown) => { filters.push((r) => r[c] === v); });
  b.maybeSingle = () => {
    if (script.breakVisibility) throw new Error('boom: candidate@example.test 9999999999');
    const rows = (table === 'candidates' ? db.candidates : []).filter((r) => filters.every((f) => f(r)));
    return Promise.resolve({ data: rows[0] ?? null, error: null });
  };
  return b;
}

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (table: string) => builder(table), rpc: async () => ({ data: null, error: null }) },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/logger.js')>()),
  createLogger: () => ({ debug: () => undefined, info: () => undefined, warn, error: () => undefined }),
}));
vi.mock('../lib/hiku/review/load.js', () => ({
  createSupabaseReviewLoader: () => ({
    precheck: async (ids: string[]) => { script.reads += 1; if (script.breakReview) throw new Error('boom: candidate@example.test'); return new Map(ids.map((id) => [id, script.precheck])); },
  }),
}));
vi.mock('../lib/hiku/review/store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/hiku/review/store.js')>();
  return {
    ...real,
    createSupabaseReviewDb: () => ({
      current: async (ids: string[]) => new Map(script.current ? ids.map((id) => [id, script.current as never]) : []),
    }),
  };
});

const { candidatesRouter } = await import('../routes/candidates.js');
const { sharedViewerGate, SHARED_VIEWER_ROUTES } = await import('../lib/shared-viewer-routes.js');
const { viewerReadOnly } = await import('../lib/rbac.js');
const { currentReviewerPromptSha } = await import('../lib/hiku/review/page.js');
const { PACKET_VERSION } = await import('../lib/hiku/review/packet.js');

const ADMIN = '0c000000-0000-4000-8000-0000000000a1';
const INTERVIEWER = '0c000000-0000-4000-8000-0000000000b1';
const VIEWER = '0c000000-0000-4000-8000-0000000000c1';
const CAND = '0c000000-0000-4000-8000-000000000d01';
const CAND_OTHER = '0c000000-0000-4000-8000-000000000d02';

// Audit and hash values that must never reach the page.
const REVIEW_ID = '0c000000-0000-4000-8000-000000000e01';
const SESSION_ID = '0c000000-0000-4000-8000-000000000e02';
const ASSESSMENT_ID = '0c000000-0000-4000-8000-000000000e03';
const PACKET_SHA = 'a'.repeat(64);

type Who = { role: 'admin' | 'interviewer' | 'viewer'; id: string; shared?: boolean } | null;
const AS = {
  admin: { role: 'admin', id: ADMIN } as Who,
  interviewer: { role: 'interviewer', id: INTERVIEWER } as Who,
  viewer: { role: 'viewer', id: VIEWER } as Who,
  shared: { role: 'viewer', id: VIEWER, shared: true } as Who,
  nobody: null as Who,
};

function appAs(who: Who) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (who === null) {
      res.status(401).json({ error: { type: 'authentication_error', message: 'Authentication required' } });
      return;
    }
    (req as unknown as { authUser: unknown }).authUser = { id: who.id, appRole: who.role, active: true, shared: who.shared === true, email: null, aal: 'aal2', orgId: null };
    next();
  });
  app.use(sharedViewerGate);
  app.use(viewerReadOnly);
  app.use('/api/candidates', candidatesRouter);
  return app;
}

const storedReview = (over: Row = {}): Row => ({
  id: REVIEW_ID,
  candidateId: CAND,
  sessionId: SESSION_ID,
  assessmentId: ASSESSMENT_ID,
  assessmentRevision: 1,
  packetSha256: PACKET_SHA,
  packetVersion: PACKET_VERSION,
  reviewerPromptSha256: currentReviewerPromptSha(),
  verdict: 'borderline',
  scorerRecommendation: 'advance',
  agreement: 'more_negative',
  confidence: 'medium',
  confidenceBasis: { answered_ratio: 0.89, substantive_turns: 9, transcript_cut: false, session_completed: true, scorer_partial: false, decisive_total: 3, decisive_with_quote: 3, quotes_kept: 6, quotes_dropped: 0, dropped_share: 0, cannot_judge_reason: null, rules_version: 1, high: { a: true } },
  metrics: [{ key: 'communication', name: 'Communication', weight_bps: 5000, level: 3, scorer_level: 4, finding: 'Clear but short.', evidence: [{ turn: 12, quote: 'I can start in a month' }], quotes_dropped: 0 }],
  summary: 'A steady reply.',
  quotesDropped: 0,
  injectionSeen: false,
  createdAt: '2026-12-19T10:00:00.000Z',
  model: 'invented-model-1',
  criteria: [{ key: 'night_shift_ok', label: 'Okay with night shifts?', result: 'meets', finding: 'Said yes.', evidence: [{ turn: 20, quote: 'night shifts are fine' }], confidence: 'high' }],
  ...over,
});

const ENV_KEYS = ['HIKU_ENABLED', 'HIKU_REVIEWS_ENABLED', 'HIKU_REVIEW_SHOW_VERDICT'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-20T10:00:00.000Z'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HIKU_ENABLED = 'true';
  process.env.HIKU_REVIEWS_ENABLED = 'true';
  process.env.HIKU_REVIEW_SHOW_VERDICT = 'true';
  db.candidates = [{ id: CAND, owner_id: INTERVIEWER }, { id: CAND_OTHER, owner_id: '0c000000-0000-4000-8000-0000000000b2' }];
  script.precheck = { code: null, latestAssessmentId: ASSESSMENT_ID };
  script.current = storedReview();
  script.reads = 0;
  script.breakVisibility = false;
  script.breakReview = false;
  warn.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const get = (who: Who, id = CAND) => request(appAs(who)).get(`/api/candidates/${id}/hiku-review`);

describe('who may read it', () => {
  it('lets an admin read', async () => {
    const res = await get(AS.admin);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('review');
  });

  it('lets an interviewer read, the same answer as an admin, on their own candidate and on anyone else\'s (M056)', async () => {
    for (const id of [CAND, CAND_OTHER]) {
      const res = await get(AS.interviewer, id);
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('review');
      expect(res.body).toEqual((await get(AS.admin, id)).body);
    }
  });

  it('refuses a viewer and a shared visitor before any read, and a signed-out caller', async () => {
    for (const who of [AS.viewer, AS.shared]) {
      const res = await get(who);
      expect(res.status).toBe(403);
    }
    expect((await get(AS.nobody)).status).toBe(401);
    expect(script.reads).toBe(0);
  });

  it('is not on the shared viewer list', () => {
    expect(SHARED_VIEWER_ROUTES.some((r) => r.path.includes('hiku-review'))).toBe(false);
  });

  it('answers a malformed id with 4xx and reads nothing', async () => {
    const res = await request(appAs(AS.admin)).get('/api/candidates/not-a-uuid/hiku-review');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(script.reads).toBe(0);
  });
});

describe('scoping and the switch', () => {
  it('answers an unknown candidate 404 and reads no review', async () => {
    const res = await get(AS.admin, '0c000000-0000-4000-8000-000000000999');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Candidate not found' });
    expect(script.reads).toBe(0);
  });

  it('answers 404 while the reviews switch is off, before any read', async () => {
    process.env.HIKU_REVIEWS_ENABLED = 'false';
    const res = await get(AS.admin);
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(script.reads).toBe(0);
  });

  it('answers 404 while Ask Hiku itself is off, even with the reviews switch on', async () => {
    process.env.HIKU_ENABLED = 'false';
    const res = await get(AS.admin);
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(script.reads).toBe(0);
    delete process.env.HIKU_ENABLED;
    expect((await get(AS.admin)).status).toBe(404);
  });

  it('answers 404 with the switch unset', async () => {
    delete process.env.HIKU_REVIEWS_ENABLED;
    expect((await get(AS.admin)).status).toBe(404);
  });

  it('sends no-store', async () => {
    expect((await get(AS.admin)).headers['cache-control']).toBe('no-store');
  });
});

describe('a failure', () => {
  it('answers 503 and logs a code only when the review read throws', async () => {
    script.breakReview = true;
    const res = await get(AS.admin);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'hiku_review_read_error' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/boom|example\.test|9999/);
  });

  it('answers 503, not a hang, when the visibility check throws', async () => {
    script.breakVisibility = true;
    const res = await get(AS.admin);
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toMatch(/boom|example\.test/);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/boom|example\.test|9999/);
  });
});

describe('what the page gets', () => {
  it('withheld under a decision-use block when a review exists, with no opinion field', async () => {
    script.precheck = { code: 'decision_blocked', latestAssessmentId: ASSESSMENT_ID, facts: { exists: true, blocked: true, restricted: false } };
    const res = await get(AS.admin);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'withheld' });
  });

  it('none under a decision-use block when there is no review (withheld says a review exists)', async () => {
    script.precheck = { code: 'decision_blocked', latestAssessmentId: ASSESSMENT_ID, facts: { exists: true, blocked: true, restricted: false } };
    script.current = null;
    expect((await get(AS.admin)).body).toEqual({ state: 'none' });
  });

  it('none under a restriction or erasure request, even with a stored review', async () => {
    script.precheck = { code: 'restricted', latestAssessmentId: ASSESSMENT_ID, facts: { exists: true, blocked: false, restricted: true } };
    expect((await get(AS.admin)).body).toEqual({ state: 'none' });
  });

  it('none when an appeal AND a restriction are both open (the loader names only the appeal)', async () => {
    // refusalOf answers `decision_blocked` first; the page reads the separate facts and lets the restriction win.
    script.precheck = { code: 'decision_blocked', latestAssessmentId: ASSESSMENT_ID, facts: { exists: true, blocked: true, restricted: true } };
    const res = await get(AS.admin);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'none' });
    expect(JSON.stringify(res.body)).not.toContain('withheld');
  });

  it('none for a candidate without a review', async () => {
    script.current = null;
    expect((await get(AS.admin)).body).toEqual({ state: 'none' });
  });

  it('shows the review with the verdict when the verdict switch is on', async () => {
    const res = await get(AS.admin);
    expect(res.body).toMatchObject({
      state: 'review',
      stale: false,
      confidence: 'medium',
      verdict_shown: true,
      verdict: 'borderline',
      agreement: 'more_negative',
      scorer_recommendation: 'advance',
      summary: 'A steady reply.',
      quotes_dropped: 0,
      model: 'invented-model-1',
      reviewed_at: '2026-12-19T10:00:00.000Z',
    });
    expect(res.body.metrics).toEqual([{ key: 'communication', name: 'Communication', level: 3, scorer_level: 4, finding: 'Clear but short.', evidence: [{ turn: 12, quote: 'I can start in a month' }] }]);
    expect(res.body.criteria).toEqual([{ key: 'night_shift_ok', label: 'Okay with night shifts?', result: 'meets', finding: 'Said yes.', evidence: [{ turn: 20, quote: 'night shifts are fine' }], confidence: 'high' }]);
    expect(res.body.confidence_basis).toMatchObject({ answered_ratio: 0.89, substantive_turns: 9, quotes_kept: 6 });
    expect(res.body.confidence_basis).not.toHaveProperty('rules_version');
    expect(res.body.confidence_basis).not.toHaveProperty('high');
  });

  it('hides the verdict, the agreement and the recommendation when the verdict switch is off', async () => {
    process.env.HIKU_REVIEW_SHOW_VERDICT = 'false';
    const res = await get(AS.admin);
    expect(res.body.state).toBe('review');
    expect(res.body.verdict_shown).toBe(false);
    expect(res.body).not.toHaveProperty('verdict');
    expect(res.body).not.toHaveProperty('agreement');
    expect(res.body).not.toHaveProperty('scorer_recommendation');
    expect(JSON.stringify(res.body)).not.toContain('borderline');
    expect(JSON.stringify(res.body)).not.toContain('advance');
  });

  it('marks a review stale when it is older than 90 days', async () => {
    script.current = storedReview({ createdAt: '2026-08-01T10:00:00.000Z' });
    expect((await get(AS.admin)).body.stale).toBe(true);
  });

  it('marks a review stale when the reviewer prompt changed since', async () => {
    script.current = storedReview({ reviewerPromptSha256: 'c'.repeat(64) });
    expect((await get(AS.admin)).body.stale).toBe(true);
  });

  it('marks a review stale when the call it covers is no longer the latest', async () => {
    script.precheck = { code: null, latestAssessmentId: '0c000000-0000-4000-8000-000000000e99' };
    expect((await get(AS.admin)).body.stale).toBe(true);
  });

  it('never carries an audit field, an id of the stored rows or a hash', async () => {
    script.current = storedReview({ requestedBy: ADMIN, conversationId: 'conv-1', runId: 'run-1', costUsd: 0.12, effort: 'high', supersededAt: null });
    const res = await get(AS.admin);
    const body = JSON.stringify(res.body);
    for (const bad of [REVIEW_ID, SESSION_ID, ASSESSMENT_ID, PACKET_SHA, String(currentReviewerPromptSha()), ADMIN, 'conv-1', 'run-1', '0.12']) expect(body).not.toContain(bad);
    for (const key of ['requested_by', 'requestedBy', 'conversation', 'run', 'cost', 'sha', 'hash', 'packet', 'prompt', 'session_id', 'assessment']) {
      expect(body.toLowerCase()).not.toContain(`"${key}`);
    }
    expect(Object.keys(res.body).sort()).toEqual(['confidence', 'confidence_basis', 'criteria', 'metrics', 'model', 'quotes_dropped', 'reviewed_at', 'scorer_recommendation', 'stale', 'state', 'summary', 'verdict', 'verdict_shown', 'agreement'].sort());
  });
});
