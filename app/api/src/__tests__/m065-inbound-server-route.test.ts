/** POST /api/internal/phone/inbound-server: auth, the closed body, and answers that never leak or throw (M065). */
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneApiRouter } from '../routes/phone.js';
import { createPhoneInboundServerRouter } from '../routes/phone-inbound-server.js';
import { DIGEST, INBOUND_ENV } from './support/inbound-world.js';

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

describe('the inbound block of GET /api/phone/health', () => {
  const health = async (bridge: () => Record<string, unknown> | null) => {
    const a = express();
    a.use((req, _res, next) => { (req as unknown as { authUser: unknown }).authUser = { id: 'u', appRole: 'admin' }; next(); });
    a.use('/p', createPhoneApiRouter({ configSource: {}, stores: {} as never, inboundServerHealth: async () => ({ settings: 'ok' }), inboundBridgeHealth: bridge }));
    const res = await request(a).get('/p/health');
    return [res.status, res.body.inbound];
  };

  it('shows the server, and the settings of the bridge as they are given', async () => {
    expect(await health(() => null)).toEqual([200, { server: { settings: 'ok' }, bridge: null }]);
    expect(await health(() => ({ on: false, signature_ready: false })))
      .toEqual([200, { server: { settings: 'ok' }, bridge: { on: false, signature_ready: false } }]);
  });

  it('settings that cannot be read do not take the page down', async () => {
    expect(await health(() => { throw new Error('x'); })).toEqual([200, { server: { settings: 'ok' }, bridge: null }]);
  });
});

describe('the settings of the bridge in GET /api/phone/health', () => {
  /** As in production: nothing about the bridge is injected, the settings come from the process. */
  const bridge = async (env: Record<string, string>) => {
    for (const [k, v] of Object.entries({ ...INBOUND_ENV, PHONE_INBOUND_ALLOW_DIGESTS: DIGEST, ...env })) vi.stubEnv(k, v);
    const a = express();
    a.use((req, _res, next) => { (req as unknown as { authUser: unknown }).authUser = { id: 'u', appRole: 'admin' }; next(); });
    a.use('/p', createPhoneApiRouter({ stores: {} as never }));
    const res = await request(a).get('/p/health');
    expect(res.status).toBe(200);
    return { block: res.body.inbound.bridge as Record<string, unknown>, text: res.text };
  };

  it('says whether calls go to the bot and what is missing', async () => {
    expect((await bridge({})).block).toEqual({
      enabled: true, on: true, audience: 'pilot', pilot_setting_count: 1, bad_digests: 0, inbound_timing_bad: false,
      sip_ready: true, livekit_ready: true, signature_ready: true, agent_name_ok: true, unknown_clips: false, info_calls: false,
      honour_halt: false, early_ring: false, deadline_ms: 5_500, barrier_ms: 3_000,
    });
    expect((await bridge({ PHONE_INBOUND_EARLY_RING: 'on' })).block).toMatchObject({ on: true, early_ring: true });
    expect((await bridge({ PHONE_INBOUND_BOT_ENABLED: 'off' })).block).toMatchObject({ enabled: false, on: false, sip_ready: true, signature_ready: true });
    expect((await bridge({ PLIVO_AUTH_TOKEN: '' })).block).toMatchObject({ enabled: true, on: false, sip_ready: true, signature_ready: false });
    expect((await bridge({ PHONE_INBOUND_SIP_PASSWORD: 'short' })).block).toMatchObject({ enabled: true, on: false, sip_ready: false, signature_ready: true });
  });

  it('never holds a value of a secret, of the pilot list or of the trunk', async () => {
    const secrets = {
      PLIVO_AUTH_TOKEN: 'secretplivotoken00001', PHONE_INBOUND_SIP_USER: 'secretsipuser', PHONE_INBOUND_SIP_PASSWORD: 'secretsippassword01',
      LIVEKIT_SIP_SUBDOMAIN: 'secret-subdomain', LIVEKIT_URL: 'wss://secret-livekit.example.test', LIVEKIT_API_KEY: 'secretlivekitkey',
      LIVEKIT_API_SECRET: 'secretlivekitsecret', PLIVO_CALLBACK_URL_KEY: 'secretkey'.repeat(5), PHONE_INBOUND_ALLOW_DIGESTS: `${DIGEST},secretnotadigest`,
    };
    const { block, text } = await bridge(secrets);
    expect(block).toMatchObject({ on: true, sip_ready: true, signature_ready: true, pilot_setting_count: 1, bad_digests: 1 });
    for (const value of [...Object.values(secrets), DIGEST, 'secret-livekit', 'secretnotadigest']) expect(text).not.toContain(value);
    expect(text).not.toContain('secret');
  });
});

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
