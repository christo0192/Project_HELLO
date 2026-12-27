/**
 * N81: they tapped "Not interested" on WhatsApp after a call was planned or booked. The candidate page says so on the one
 * call still to come. The route asks 0261 whatsapp_said_no, reads only, and never fails on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';

const { db } = vi.hoisted(() => ({
  db: { engagements: [] as unknown[], said: { data: null, error: null } as { data: unknown; error: unknown } | Error, rpcs: [] as unknown[][] },
}));

vi.mock('../lib/supabase.js', () => ({
  RESUME_BUCKET: 'resumes_v2',
  supabase: {
    from: (table: string) => {
      const data = table === 'candidates' ? { id: CANDIDATE, owner_id: null } : table === 'phone_engagements' ? db.engagements : [];
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit', 'maybeSingle', 'insert']) chain[m] = () => chain;
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data, error: null }).then(ok);
      return chain;
    },
    rpc: async (...args: unknown[]) => {
      db.rpcs.push(args);
      if (db.said instanceof Error) throw db.said;
      return db.said;
    },
  },
}));

const CANDIDATE = '00000000-0000-4000-8000-0000000000c1';
const engagement = (id: string, state: string, terminal_at: string | null = null) => ({ id, cycle_number: 1, state, terminal_at, session_id: null });
const BEARER = 'fake.header.payload';
const user: AuthUser = { id: 'user-admin-0000-0000-000000000001', email: 'admin@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: 'org-0000-0000-0000-000000000001' };
const read = async () => {
  const app = createApp({
    nodeEnv: 'test', webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(user, BEARER) },
    auditSinkOverride: async () => {},
  });
  const res = await request(app).get(`/api/candidates/${CANDIDATE}/phone-cycles`).set('Authorization', `Bearer ${BEARER}`);
  expect(res.status).toBe(200);
  return res.body.cycles as Array<Record<string, unknown>>;
};

beforeEach(() => {
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  db.engagements = [engagement('e2', 'eligible'), engagement('e1', 'completed', '2026-12-01T10:00:00Z')];
  db.said = { data: null, error: null };
  db.rpcs = [];
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('N81: "Not interested" on a planned call', () => {
  it('on the call still to come only, asked for once', async () => {
    db.said = { data: true, error: null };
    const [now, before] = await read();
    expect(now!.whatsapp_said_no).toBe(true);
    expect(before).not.toHaveProperty('whatsapp_said_no');
    expect(db.rpcs).toEqual([['whatsapp_said_no', { p_engagement_id: 'e2' }], ['whatsapp_natural_hold', { p_engagement_id: 'e2', p_now: expect.any(String) }]]);
  });

  it('they did not, a missing function or a failed read: the card as before', async () => {
    for (const said of [{ data: false, error: null }, { data: null, error: null }, { data: null, error: { code: 'PGRST202' } }, new Error('down')]) {
      db.said = said;
      expect((await read())[0]).not.toHaveProperty('whatsapp_said_no');
    }
  });

  it.each(['dialing', 'in_call', 'reconnecting'])('%s: nothing is planned, nothing is asked', async (state) => {
    db.engagements = [engagement('e2', state)];
    await read();
    expect(db.rpcs).toEqual([]);
  });
});
