/**
 * POST / PUT /api/roles queue the question-parts job and nothing about the
 * save changes: same status, same body, same database calls, whether the queue
 * works, throws or the switch is off.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createRequireAuth, mockAuthGetUser, type AuthUser } from '../lib/auth.js';
import { finalErrorHandler } from '../lib/validation.js';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));
vi.mock('../lib/audit.js', () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));

const { rolesRouter } = await import('../routes/roles.js');
const { supabase } = await import('../lib/supabase.js');
const { setQuestionPartsQueueForTests, QUESTION_PARTS_QUEUE } = await import('../lib/question-parts-jobs.js');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
const AUTH = { Authorization: `Bearer ${JWT}` };
const ROLE = '11111111-1111-4111-8111-111111111111';
const OWNER = '00000000-0000-4000-8000-0000000000ff';
const TEMPLATE = [
  { id: 'q1', question: 'Tell me about yourself?', weight: 1, category: 'introduction' },
  { id: 'q2', question: 'What sales targets were you given, and what did you achieve?', weight: 1, category: 'profile_relevance' },
];
const ROW = { id: ROLE, title: 'Inside Sales Advisor', screening_template: TEMPLATE };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function chain(table: string): any {
  if (!['roles', 'candidate_screening_questions'].includes(table)) {
    throw new Error(`PGRST205: relation "screening_v2.${table}" does not exist`);
  }
  const api = {
    insert: () => api, update: () => api, delete: () => api, select: () => api,
    eq: () => api, neq: () => api,
    single: () => Promise.resolve({ data: ROW, error: null }),
    then: (resolve: (r: { error: null }) => void) => resolve({ error: null }),
  };
  return api;
}

function app() {
  const user: AuthUser = { id: OWNER, email: 'r@example.com', aal: 'aal2', active: true, appRole: 'admin', orgId: null };
  const a = express();
  a.use(express.json());
  a.use(createRequireAuth({ getUser: mockAuthGetUser(user, JWT) }));
  a.use('/api/roles', rolesRouter);
  a.use(finalErrorHandler);
  return a;
}

let enqueue: ReturnType<typeof vi.fn>;
beforeEach(() => {
  (supabase.from as ReturnType<typeof vi.fn>).mockImplementation(chain);
  enqueue = vi.fn().mockResolvedValue(undefined);
  setQuestionPartsQueueForTests({ enqueue: enqueue as never });
});
afterEach(() => {
  setQuestionPartsQueueForTests(null);
  delete process.env.QUESTION_PARTS_AUTO;
});

/** The route does not await the enqueue; let it settle before asserting. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('a role save queues its question parts (switch on)', () => {
  beforeEach(() => { process.env.QUESTION_PARTS_AUTO = 'on'; });

  it('PUT with a template: one job for this role', async () => {
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: TEMPLATE });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ROW);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toBe(QUESTION_PARTS_QUEUE);
    expect(enqueue.mock.calls[0][1]).toEqual({ kind: 'role', roleId: ROLE });
    expect(enqueue.mock.calls[0][2].dedupKey).toMatch(new RegExp(`^question-parts:role:${ROLE}:fnv1a32:`));
  });

  it('POST create: one job for the new role', async () => {
    const res = await request(app()).post('/api/roles').set(AUTH).send({ title: 'Inside Sales Advisor', screening_template: TEMPLATE });
    await settle();
    expect(res.status).toBe(201);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][1]).toEqual({ kind: 'role', roleId: ROLE });
  });

  it('PUT without a template (a rename): no job', async () => {
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ title: 'Senior Advisor' });
    await settle();
    expect(res.status).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a queue that throws changes nothing about the save', async () => {
    enqueue.mockRejectedValue(new Error('queue down'));
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: TEMPLATE });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ROW);
  });

  it('a queue that never answers does not hold the save', async () => {
    enqueue.mockReturnValue(new Promise(() => {}));
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: TEMPLATE });
    expect(res.status).toBe(200);
  });
});

describe('switch off', () => {
  it('no job, same response', async () => {
    const res = await request(app()).put(`/api/roles/${ROLE}`).set(AUTH).send({ screening_template: TEMPLATE });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ROW);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
