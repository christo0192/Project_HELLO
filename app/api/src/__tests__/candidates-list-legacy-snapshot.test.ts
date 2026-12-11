/**
 * M045 S9: GET /api/candidates answers byte for byte what it answered before the
 * list enrichment moved out of the route (lib/candidate-list-enrichment.ts).
 *
 * The snapshots under fixtures/candidates-list-legacy/ were recorded from the
 * route as it stood on main (eb354e92), BEFORE the move, over a fixture that
 * covers every status, phone state and reason, review state, intake type,
 * resume-review value, decision block, arriving shell, R1-excluded assessment,
 * re-screen, Ashby job state and candidates with no assessment
 * (support/candidate-list-fixture.ts). The comparison is on the raw response
 * text, so a changed key order, a changed number format or an extra field
 * fails it, not only a changed value.
 *
 * The one edit since the recording is mechanical: the fixture's made-up phone
 * numbers moved to an obviously invalid range (`+9198000000NN` became
 * `+9100000000NN`, no Indian mobile starts with 0), and the same text
 * replacement was applied to the snapshots (only the admin answers carry
 * numbers; every other byte is as recorded).
 *
 * Three callers, because the answer depends on the role: an admin (every
 * field), a viewer (no phone number, no phone reason) and an interviewer (own
 * candidates only). And one with CANDIDATE_LIST_MODE unset, which is the
 * default: no read model code runs on the request (the facts tables are never
 * read).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { scaleDb as engine } from './support/scale-db.js';
import { FIXTURE_OWNER, seedCandidateListFixture } from './support/candidate-list-fixture.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';

function user(appRole: AuthUser['appRole'], id: string): AuthUser {
  return { id, email: `${appRole}@example.com`, aal: 'aal2', active: true, appRole, orgId: null };
}

async function listAs(u: AuthUser, path = '/api/candidates'): Promise<request.Response> {
  const app = createApp({
    nodeEnv: 'test',
    webOrigin: 'http://localhost:5173',
    authDeps: { getUser: mockAuthGetUser(u, JWT) },
    auditSinkOverride: async () => {},
  });
  return request(app).get(path).set('Authorization', `Bearer ${JWT}`).timeout(5000);
}

beforeEach(() => {
  engine.reset();
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  vi.stubEnv('CANDIDATE_LIST_MODE', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  seedCandidateListFixture(engine);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('GET /api/candidates is byte-identical to the answer before the move', () => {
  it('as an admin', async () => {
    const res = await listAs(user('admin', '0a000000-0000-4000-8000-0000000000aa'));
    expect(res.status).toBe(200);
    await expect(res.text).toMatchFileSnapshot('./fixtures/candidates-list-legacy/admin.json');
  });

  it('as a viewer (no phone number, no phone reason)', async () => {
    const res = await listAs(user('viewer', '0a000000-0000-4000-8000-0000000000bb'));
    expect(res.status).toBe(200);
    await expect(res.text).toMatchFileSnapshot('./fixtures/candidates-list-legacy/viewer.json');
  });

  it('as an interviewer (own candidates only)', async () => {
    const res = await listAs(user('interviewer', FIXTURE_OWNER));
    expect(res.status).toBe(200);
    await expect(res.text).toMatchFileSnapshot('./fixtures/candidates-list-legacy/interviewer.json');
  });

  it('as an admin with the phone flag off (no phone table read)', async () => {
    vi.stubEnv('PHONE_SCREENING_ENABLED', 'false');
    const res = await listAs(user('admin', '0a000000-0000-4000-8000-0000000000aa'));
    expect(res.status).toBe(200);
    await expect(res.text).toMatchFileSnapshot('./fixtures/candidates-list-legacy/admin-phone-off.json');
    expect(engine.queries.some((q) => q.table === 'phone_engagements')).toBe(false);
  });

  it('with the switch at its default, the request reads no read model table and calls no rpc', async () => {
    const rpc = vi.fn();
    engine.rpc = (name, args) => { rpc(name, args); return { data: null, error: null }; };
    const res = await listAs(user('admin', '0a000000-0000-4000-8000-0000000000aa'));
    expect(res.status).toBe(200);
    // Give a sampled shadow comparison, were one wrongly scheduled, time to run.
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.queries.map((q) => q.table).filter((t) => t.startsWith('candidate_list'))).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });
});
