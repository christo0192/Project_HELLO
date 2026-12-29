/**
 * Phase 9 L2 — GET /api/me (invariant 7).
 * Requires existing recruiter auth (NOT public). Returns the current
 * validated JWT email + authoritative membership role/active.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { viewerReadOnly } from '../lib/rbac.js';
import { meRouter } from '../routes/me.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));

const JWT_AAL2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';

function makeApp(user: AuthUser, token: string = JWT_AAL2) {
  const app = express();
  app.use(express.json());
  app.use(createRequireAuth({ getUser: mockAuthGetUser(user, token) }));
  app.use(viewerReadOnly);
  app.use('/api/me', meRouter);
  return app;
}

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'user-admin-0000-0000-000000000001',
    email: 'admin@example.com',
    aal: 'aal2',
    active: true,
    appRole: 'admin',
    orgId: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/me', () => {
  it('is NOT public — 401 without auth', async () => {
    const app = makeApp(makeUser());
    const res = await request(app).get('/api/me');
    expect(res.status).toBe(401);
    expect(res.body.error.type).toBe('authentication_error');
  });

  it('returns userId + validated JWT email + authoritative membership role/active for admin', async () => {
    const app = makeApp(makeUser());
    const res = await request(app).get('/api/me').set('Authorization', `Bearer ${JWT_AAL2}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: 'user-admin-0000-0000-000000000001',
      email: 'admin@example.com',
      role: 'admin',
      active: true,
      // PR-L: the legacy browser lane is enabled unless explicitly retired.
      legacyBrowserScreeningEnabled: true,
      // M039: additive; every staff answer says staff.
      principal: 'staff',
    });
  });

  it('PR-L: reports the legacy browser lane as retired when the switch is false', async () => {
    const previous = process.env.LEGACY_BROWSER_SCREENING_ENABLED;
    process.env.LEGACY_BROWSER_SCREENING_ENABLED = 'false';
    try {
      const app = makeApp(makeUser({ appRole: 'interviewer' }));
      const res = await request(app).get('/api/me').set('Authorization', `Bearer ${JWT_AAL2}`);
      expect(res.status).toBe(200);
      expect(res.body.legacyBrowserScreeningEnabled).toBe(false);
      expect(res.body.role).toBe('interviewer');
    } finally {
      if (previous === undefined) delete process.env.LEGACY_BROWSER_SCREENING_ENABLED;
      else process.env.LEGACY_BROWSER_SCREENING_ENABLED = previous;
    }
  });

  it('says r1 only while this server runs R1, for every staff role and never for a shared viewer', async () => {
    // The person is set directly: the sign-in seam of makeApp never yields a shared viewer.
    const read = async (over: Partial<AuthUser>) => {
      const app = express();
      app.use((req, _res, next) => { req.authUser = makeUser(over); next(); });
      app.use('/api/me', meRouter);
      const res = await request(app).get('/api/me');
      expect(res.status).toBe(200);
      return res.body as Record<string, unknown>;
    };
    try {
      vi.stubEnv('R1_ENABLED', 'true');
      for (const appRole of ['admin', 'interviewer', 'viewer'] as const) expect((await read({ appRole })).r1).toBe(true);
      const shared = await read({ appRole: 'viewer', shared: true });
      expect(shared.principal).toBe('shared_viewer');
      expect(shared).not.toHaveProperty('r1');
      // Off, unset or a value nobody defined: the key is not there at all.
      for (const value of ['false', '', 'yes']) {
        vi.stubEnv('R1_ENABLED', value);
        expect(await read({})).not.toHaveProperty('r1');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns interviewer role from the membership resolver', async () => {
    const app = makeApp(makeUser({ id: 'user-int-0000-0000-000000000002', email: 'int@example.com', appRole: 'interviewer' }));
    const res = await request(app).get('/api/me').set('Authorization', `Bearer ${JWT_AAL2}`);
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('interviewer');
    expect(res.body.email).toBe('int@example.com');
  });

  it('returns viewer role for viewers (any active recruiter)', async () => {
    const app = makeApp(makeUser({ id: 'user-view-0000-0000-000000000003', email: 'viewer@example.com', appRole: 'viewer', aal: 'aal1' }));
    const res = await request(app).get('/api/me').set('Authorization', `Bearer ${JWT_AAL2}`);
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('viewer');
    expect(res.body.active).toBe(true);
  });

  it('does not leak membership of other users or PII beyond the caller', async () => {
    const app = makeApp(makeUser());
    const res = await request(app).get('/api/me').set('Authorization', `Bearer ${JWT_AAL2}`);
    expect(JSON.stringify(res.body)).not.toContain('phone');
    expect(JSON.stringify(res.body)).not.toContain('memberships');
  });
});
