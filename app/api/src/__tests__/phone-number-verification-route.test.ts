/**
 * POST /api/candidates/:id/phone-number-verification. Until 2026-12-17 the body
 * pattern held a doubled backslash, so the live route refused every Indian
 * mobile; the web tests mock the API and never saw it. These run the real route.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
  RESUME_BUCKET: 'resumes_v2',
}));
const { candidatesRouter } = await import('../routes/candidates.js');
const { finalErrorHandler } = await import('../lib/validation.js');
const { supabase } = await import('../lib/supabase.js');

const CANDIDATE = '0cd4b8e0-0000-4000-8000-000000000001';
const LINK = 'aaaaaaaa-0000-4000-8000-000000000001';
const MOBILE = '+919812345670';
let pending: unknown;
const rpc = vi.mocked(supabase.rpc) as unknown as ReturnType<typeof vi.fn>;

const send = (phone_e164: string, appRole = 'admin') => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { authUser: unknown }).authUser = { id: '66666666-6666-4666-8666-666666666666', appRole };
    next();
  });
  app.use('/api/candidates', candidatesRouter);
  app.use(finalErrorHandler);
  return request(app).post(`/api/candidates/${CANDIDATE}/phone-number-verification`).send({ phone_e164 });
};
const rpcNames = () => rpc.mock.calls.map((c) => c[0]);

beforeEach(() => {
  process.env.PHONE_SCREENING_ENABLED = 'true';
  pending = { data: [{ application_link_id: LINK }], error: null };
  const chain: Record<string, unknown> = { then: (r: (v: unknown) => unknown) => Promise.resolve(pending).then(r) };
  for (const m of ['select', 'eq', 'is', 'limit']) chain[m] = () => chain;
  vi.mocked(supabase.from).mockReturnValue(chain as never);
  rpc.mockReset();
  rpc.mockImplementation(async (name: string) => ({
    data: { status: name === 'verify_candidate_phone' ? 'ok' : 'eligible' }, error: null,
  }));
});
afterEach(() => { delete process.env.PHONE_SCREENING_ENABLED; });

describe('phone number verification', () => {
  it('saves a real Indian mobile, then checks the waiting first call again', async () => {
    const res = await send(MOBILE);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, prerequisite_status: 'eligible' });
    expect(rpc.mock.calls[0]).toEqual(['verify_candidate_phone', expect.objectContaining({ p_candidate_id: CANDIDATE, p_phone_e164: MOBILE })]);
    expect(rpc.mock.calls[1]).toEqual(['ensure_ashby_phone_engagement', expect.objectContaining({ p_application_link_id: LINK })]);
  });

  it.each(['9812345670', '+915812345670', '+91981234567', '\\+919812345670', '+14155550100'])('refuses %s and calls nothing', async (bad) => {
    expect((await send(bad)).status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('starts nothing when no first call is waiting, or more than one is', async () => {
    for (const rows of [[], [{ application_link_id: LINK }, { application_link_id: LINK }]]) {
      rpc.mockClear();
      pending = { data: rows, error: null };
      expect((await send(MOBILE)).body).toEqual({ ok: true, prerequisite_status: null });
      expect(rpcNames()).toEqual(['verify_candidate_phone']);
    }
  });

  it('the number stays saved when the re-check fails', async () => {
    rpc.mockImplementation(async (name: string) => (name === 'verify_candidate_phone'
      ? { data: { status: 'ok' }, error: null } : { data: null, error: { message: 'boom' } }));
    const res = await send(MOBILE);
    expect(res.status).toBe(200);
    expect(res.body.prerequisite_status).toBeNull();
  });

  it('is admin only, and a refusal starts nothing', async () => {
    expect((await send(MOBILE, 'interviewer')).status).toBe(403);
    rpc.mockResolvedValue({ data: { status: 'candidate_not_found' }, error: null });
    expect((await send(MOBILE)).status).toBe(404);
    expect(rpcNames()).toEqual(['verify_candidate_phone']);
  });
});
