/**
 * GET /api/candidates/:id: each session carries its review mark (0171), so the candidate page can show
 * "Mark reviewed" or "Reviewed by ..." for the screening on screen with no request of its own. A failed
 * marks read leaves `review_mark` off every session, and the page then shows no review control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { tableDb, type Row } from './support/table-fake-db.js';

vi.mock('../lib/supabase.js', async () => {
  const { tableDb } = await import('./support/table-fake-db.js');
  return { supabase: tableDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const admin: AuthUser = {
  id: 'user-admin-0000-0000-000000000001', email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null,
};
const CANDIDATE = '00000000-0000-4000-8000-0000000000c1';
const FIRST = '5e000000-0000-4000-8000-0000000000a1';
const RESCREEN = '5e000000-0000-4000-8000-0000000000a2';
const REVIEWER = 'user-int-0000-0000-000000000002';

const get = () =>
  request(createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', authDeps: { getUser: mockAuthGetUser(admin, JWT) }, auditSinkOverride: async () => {} }))
    .get(`/api/candidates/${CANDIDATE}`)
    .set('Authorization', `Bearer ${JWT}`)
    .timeout(5000);

beforeEach(() => {
  tableDb.reset({
    candidates: [{ id: CANDIDATE, name: 'Test Candidate', owner_id: admin.id, decision_use_blocked_at: null, resume_id: null }],
    call_sessions: [
      { id: FIRST, candidate_id: CANDIDATE, mode: 'live', status: 'completed', interview_round_id: null, started_at: '2026-12-01T10:00:00Z' },
      { id: RESCREEN, candidate_id: CANDIDATE, mode: 'live', status: 'completed', interview_round_id: null, started_at: '2026-12-05T10:00:00Z' },
    ],
    phone_review_marks: [{ session_id: FIRST, candidate_id: CANDIDATE, reviewed_by: REVIEWER, reviewed_at: '2026-12-02T09:00:00.000Z' }],
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/candidates/:id: each session\'s mark', () => {
  it('carries review_mark on every session: the marked one with who and when, the re-screen null', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const byId = new Map((res.body.sessions as Row[]).map((s) => [s.id, s]));
    expect(byId.get(FIRST)!.review_mark).toEqual({ reviewed_at: '2026-12-02T09:00:00.000Z', reviewed_by: REVIEWER });
    expect(byId.get(RESCREEN)!.review_mark).toBeNull();
  });

  it('leaves review_mark off every session when the marks cannot be read', async () => {
    tableDb.fail.add('phone_review_marks:select');
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.sessions).toHaveLength(2);
    for (const s of res.body.sessions as Row[]) expect(s).not.toHaveProperty('review_mark');
  });

  it('says which open phone interview waits for its next call (0269), and reads nothing when none is open', async () => {
    await get();
    expect(tableDb.calls.some((c) => c.table === 'phone_engagements')).toBe(false);
    const engagement = 'e0000000-0000-4000-8000-0000000000e1';
    Object.assign(tableDb.tables.call_sessions![1]!, { status: 'in_progress', phone_engagement_id: engagement });
    for (const [state, waits] of [['eligible', true], ['in_call', undefined]] as const) {
      tableDb.tables.phone_engagements = [{ id: engagement, state }];
      const byId = new Map(((await get()).body.sessions as Row[]).map((s) => [s.id, s]));
      expect(byId.get(RESCREEN)!.between_calls).toBe(waits);
      expect(byId.get(FIRST)).not.toHaveProperty('between_calls');
    }
  });
});
