/**
 * Reviewed / Not reviewed on the Candidates list and the candidate page (0171).
 *
 * The list's state follows the candidate's latest phone scorecard: the session it is about is the
 * screening the row describes. Marked: reviewed. Unmarked: not_reviewed. No phone scorecard (queued,
 * never reached, mid-call, R1 only), a scorecard naming no session, or an appeal blocking decision use:
 * neither (null). A re-screen is a new session (traced below), so its scorecard starts not_reviewed. A
 * failed marks read leaves the fields off every row, so the web shows no filter rather than a wrong one.
 * The candidate page's per-session mark is pinned in candidate-detail-review-mark.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { RESUMABLE_SESSION_STATUSES } from '../lib/phone-runtime/read.js';
import { scaleDb as engine, type Row } from './support/scale-db.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = 'Bearer ' + JWT;
const admin: AuthUser = {
  id: 'user-admin-0000-0000-000000000001', email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null,
};

const cid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const sid = (i: number, k = 0) => `5e000000-0000-4000-8000-${String(i * 10 + k).padStart(12, '0')}`;
const iso = (minute: number) => new Date(Date.UTC(2026, 11, 1) + minute * 60_000).toISOString();
const REVIEWER = 'user-int-0000-0000-000000000002';

function appFor(user: AuthUser = admin) {
  return createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, JWT) },
    auditSinkOverride: async () => {},
  });
}

const get = (p: string) => request(appFor()).get(p).set('Authorization', AUTH).timeout(5000);

function candidate(i: number, over: Row = {}): void {
  (engine.tables.candidates ??= []).push({
    id: cid(i), name: `Candidate ${i}`, email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null,
    status: 'screened', role_id: null, created_at: iso(i), decision_use_blocked_at: null, resume_id: null, owner_id: admin.id, ...over,
  });
}

function scorecard(i: number, sessionId: string | null, minute: number): void {
  (engine.tables.assessments ??= []).push({
    id: `a-${i}-${minute}`, candidate_id: cid(i), session_id: sessionId, overall_score: 60, recommendation: 'hold', created_at: iso(minute),
  });
}

function session(i: number, k: number, over: Row = {}): void {
  (engine.tables.call_sessions ??= []).push({
    id: sid(i, k), candidate_id: cid(i), mode: 'live', status: 'completed', interview_round_id: null, started_at: iso(100 + i * 10 + k), ...over,
  });
}

function mark(sessionId: string, candidateIndex: number): void {
  (engine.tables.phone_review_marks ??= []).push({
    session_id: sessionId, candidate_id: cid(candidateIndex), reviewed_by: REVIEWER, reviewed_at: '2026-12-10T09:00:00.000Z',
  });
}

const rowOf = (body: Row[], i: number) => body.find((row) => row.id === cid(i)) as Row;

beforeEach(() => {
  engine.reset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/candidates: the review state of each row', () => {
  it('reads reviewed, not reviewed and neither, with who and when', async () => {
    candidate(0); session(0, 0); scorecard(0, sid(0, 0), 10); mark(sid(0, 0), 0);
    candidate(1); session(1, 0); scorecard(1, sid(1, 0), 11);
    candidate(2); // queued, never reached, or mid-call: no phone scorecard
    candidate(3); scorecard(3, null, 13); // a legacy scorecard that names no session
    candidate(4, { decision_use_blocked_at: '2026-12-09T00:00:00Z' }); session(4, 0); scorecard(4, sid(4, 0), 14);
    const res = await get('/api/candidates');
    expect(res.status).toBe(200);
    expect(rowOf(res.body, 0)).toMatchObject({ review_state: 'reviewed', reviewed_by: REVIEWER, reviewed_at: '2026-12-10T09:00:00.000Z' });
    expect(rowOf(res.body, 1)).toMatchObject({ review_state: 'not_reviewed', reviewed_by: null, reviewed_at: null });
    for (const i of [2, 3, 4]) expect(rowOf(res.body, i), String(i)).toMatchObject({ review_state: null, reviewed_by: null, reviewed_at: null });
  });

  it('follows the latest screening: a re-screen\'s scorecard starts not reviewed, whatever the old one says', async () => {
    candidate(0); session(0, 0); session(0, 1);
    scorecard(0, sid(0, 0), 10); mark(sid(0, 0), 0);
    scorecard(0, sid(0, 1), 50); // the re-screen, scored later, on a new session
    expect(rowOf((await get('/api/candidates')).body, 0).review_state).toBe('not_reviewed');
  });

  it('keeps an R1 interview\'s scorecard out of it: the phone screening decides', async () => {
    candidate(0); session(0, 0); scorecard(0, sid(0, 0), 10); mark(sid(0, 0), 0);
    session(0, 1, { interview_round_id: '20000000-0000-4000-8000-000000000001' });
    scorecard(0, sid(0, 1), 60);
    expect(rowOf((await get('/api/candidates')).body, 0).review_state).toBe('reviewed');
  });

  it('leaves the review fields off every row when the marks cannot be read', async () => {
    candidate(0); session(0, 0); scorecard(0, sid(0, 0), 10);
    candidate(1);
    engine.failWhen = (q) => q.table === 'phone_review_marks';
    const res = await get('/api/candidates');
    expect(res.status).toBe(200);
    for (const row of res.body as Row[]) {
      expect(row).not.toHaveProperty('review_state');
      expect(row).not.toHaveProperty('reviewed_at');
      expect(row).not.toHaveProperty('reviewed_by');
    }
  });

  it('reads the marks in id batches, past the URL limit', async () => {
    for (let i = 0; i < 230; i += 1) { candidate(i); session(i, 0); scorecard(i, sid(i, 0), 300 + i); if (i % 2 === 0) mark(sid(i, 0), i); }
    const res = await get('/api/candidates');
    expect(res.status).toBe(200);
    expect((res.body as Row[]).filter((row) => row.review_state === 'reviewed')).toHaveLength(115);
    expect((res.body as Row[]).filter((row) => row.review_state === 'not_reviewed')).toHaveLength(115);
    const markReads = engine.queries.filter((q) => q.table === 'phone_review_marks');
    expect(markReads.length).toBeGreaterThanOrEqual(3);
    expect(markReads.every((q) => !q.overflowed && (q.inValues?.length ?? 0) <= 100)).toBe(true);
  });
});

describe('the session the list judges is the one its page can mark (ruling 2026-12-10)', () => {
  const put = (sessionId: string) => request(appFor()).put(`/api/review-marks/phone/${sessionId}`).set('Authorization', AUTH).timeout(5000);
  const stateOf = async (i: number) => rowOf((await get('/api/candidates')).body, i).review_state;

  it('(a) a session the partial-scoring sweep scored after it expired: Not reviewed, then one mark makes it Reviewed', async () => {
    candidate(0); session(0, 0, { status: 'expired', terminal_reason: 'grace_timeout' }); scorecard(0, sid(0, 0), 10);
    expect(await stateOf(0)).toBe('not_reviewed');
    expect((await put(sid(0, 0))).status).toBe(200);
    expect(await stateOf(0)).toBe('reviewed');
  });

  it('(b) a newer completed session with no scorecard yet: the list judges the older scored one, and marking it settles the list', async () => {
    candidate(0); session(0, 0); scorecard(0, sid(0, 0), 10);
    session(0, 1); // newer, completed, scoring failed or still running
    expect(await stateOf(0)).toBe('not_reviewed');
    expect((await put(sid(0, 0))).status).toBe(200);
    expect(await stateOf(0)).toBe('reviewed');
  });

  it('(c) an older session re-scored after a newer one: the re-scored session is the one judged and marked', async () => {
    candidate(0); session(0, 0); session(0, 1);
    scorecard(0, sid(0, 1), 10);
    scorecard(0, sid(0, 0), 50); // the older session, re-scored later
    expect((await put(sid(0, 1))).status).toBe(200);
    expect(await stateOf(0)).toBe('not_reviewed');
    expect((await put(sid(0, 0))).status).toBe(200);
    expect(await stateOf(0)).toBe('reviewed');
  });
});

describe('the marks read costs no round trip of its own', () => {
  it('runs in the same Promise.all as the Ashby links and the phone progress reads', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.resolve(here, '../routes/candidates.ts'), 'utf8');
    expect(source).toMatch(/await Promise\.all\(\[\s*loadResumeReview\(\),\s*loadCandidatePhoneProgress\(ids\),\s*readPhoneMarks\(supabase, reviewSessions\)/);
    expect(source.match(/readPhoneMarks\(supabase, reviewSessions\)/g)).toHaveLength(1);
  });
});

describe('a re-screen is a new session (traced 2026-12-10)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const migrations = path.resolve(here, '../../../supabase/migrations');

  it('request_phone_rescreen opens a new engagement that names no session', () => {
    // 0114 holds the newest body of request_phone_rescreen.
    const sql = readFileSync(path.join(migrations, '0114_phone_outcome_integrity.sql'), 'utf8');
    const body = sql.slice(sql.indexOf('create or replace function screening_v2.request_phone_rescreen'));
    const insert = /insert into screening_v2\.phone_engagements\s*\(([^)]*)\)/.exec(body);
    expect(insert).not.toBeNull();
    expect(insert![1]).not.toMatch(/\bsession_id\b/);
  });

  it('the dial loop only ever resumes a live session, never a finished one, so a re-screen mints a new id', () => {
    expect([...RESUMABLE_SESSION_STATUSES]).toEqual(['created', 'waiting', 'in_progress']);
    expect(RESUMABLE_SESSION_STATUSES as readonly string[]).not.toContain('completed');
  });
});
