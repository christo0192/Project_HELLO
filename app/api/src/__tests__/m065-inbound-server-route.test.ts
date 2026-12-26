/** POST /api/internal/phone/inbound-server: auth, the closed body, and answers that never leak or throw (M065). */
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneInboundServerRouter } from '../routes/phone-inbound-server.js';

const SECRET = 's'.repeat(40);
const BODY = { machine_id: 'aaaaaa1', boot_id: 'b0000001', event: 'poll' };
const config = { state: 'ok', app: 'example-inbound-app', token: 't', mode: 'suspend' } as const;

function app(workerPost: (p: unknown) => Promise<unknown>, cfg: Record<string, unknown> = config) {
  const a = express();
  a.use('/x', express.json({ limit: '4kb' }), createPhoneInboundServerRouter({ runtime: () => ({ config: cfg, workerPost }) as never, now: () => 123 }));
  return a;
}
const post = (a: express.Express, body: unknown = BODY, auth: string | null = `Bearer ${SECRET}`) => {
  const r = request(a).post('/x').set('content-type', 'application/json');
  return (auth === null ? r : r.set('authorization', auth)).send(JSON.stringify(body));
};

afterEach(() => { vi.unstubAllEnvs(); });

describe('the worker route of the inbound server', () => {
  it('needs the worker secret', async () => {
    const worker = vi.fn();
    vi.stubEnv('WORKER_CONTEXT_SECRET', '');
    expect((await post(app(worker))).status).toBe(503);
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
    expect((await post(app(worker), BODY, null)).status).toBe(401);
    expect((await post(app(worker), BODY, 'Bearer nope')).status).toBe(403);
    expect((await post(app(worker), BODY, `Bearer ${'t'.repeat(40)}`)).status).toBe(403);
    expect(worker).not.toHaveBeenCalled();
  });

  it('answers the claim, the permission to sleep, the mode and the time', async () => {
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
    const worker = vi.fn(async () => ({ mode: 'suspend', answer: { status: 'ok', phase: 'claimed', sleep: false, claim: { call_uuid: 'u', kind: 'call' } } }));
    const res = await post(app(worker));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'ok', phase: 'claimed', claim: { call_uuid: 'u', kind: 'call' }, sleep: false, mode: 'suspend', server_time_ms: 123 });
    expect(worker).toHaveBeenCalledWith({ machineId: 'aaaaaa1', bootId: 'b0000001', event: 'poll', code: null, ok: null });
  });

  it.each(['unknown', 'stale'])('%s changes nothing and says so', async (status) => {
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
    const res = await post(app(async () => ({ mode: 'suspend', answer: { status } })));
    expect(res.body).toMatchObject({ ok: true, status, phase: null, claim: null, sleep: false });
  });

  it('a closed body', async () => {
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
    const worker = vi.fn();
    for (const bad of [{}, { ...BODY, extra: 1 }, { ...BODY, event: 'suspended' }, { ...BODY, machine_id: '../x' }, { ...BODY, code: 'A b' }, []]) {
      expect((await post(app(worker), bad)).status).toBe(400);
    }
    expect(worker).not.toHaveBeenCalled();
  });

  it('no server configured, or a database that fails: 503, no detail', async () => {
    vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
    expect((await post(app(vi.fn(), { state: 'off', app: null }))).body).toEqual({ ok: false, error: 'inbound_server_off' });
    const res = await post(app(async () => { throw new Error('relation "secret" at +919000000001'); }));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'inbound_server_unavailable' });
  });
});
