/**
 * RATE_LIMIT_PER_CALLER: each kind of caller has its own request allowance (lib/caller-rate-limit.ts),
 * and an address is the caller's real one (lib/rate-limit.ts, getClientIp).
 *
 * The app is the real one. `from()` sets the socket peer, because a local test client always connects
 * from loopback: production's peer is Fly's proxy, a private IPv4 address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request } from 'express';
import request from 'supertest';

vi.mock('dotenv/config', () => ({}));
vi.mock('../lib/supabase.js', () => ({
  supabase: { from: vi.fn(), rpc: vi.fn(async () => ({ data: null, error: null })), auth: { getUser: vi.fn() } },
  RESUME_BUCKET: 'resumes_v2',
}));

import { createApp } from '../app.js';
import type { LocalTokenVerify } from '../lib/jwt-verify.js';
import { MemoryRateLimitStore, getClientIp, setRateLimitStore } from '../lib/rate-limit.js';

const PROXY = '172.16.4.2';
const STRANGER = '203.0.113.10';
const OTHER = '198.51.100.20';
const WORKER_SECRET = 'w'.repeat(40);
const WATCHER_SECRET = 'i'.repeat(40);
const STAFF_A = 'staff.token-a.signature';
const STAFF_B = 'staff.token-b.signature';
const LIMIT = 5;

const verify: LocalTokenVerify = async (token) => {
  const sub = { [STAFF_A]: 'user-a', [STAFF_B]: 'user-b' }[token];
  return sub
    ? { kind: 'ok', claims: { sub, sessionId: 's', email: null, expMs: Date.now() + 60_000 } }
    : { kind: 'invalid' };
};

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let app: Handler;

/** The app as reached from one socket peer. */
function from(peer: string): Handler {
  return (req, res) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true });
    app(req, res);
  };
}
const via = (address: string, path = '/api/roles') => request(from(PROXY)).get(path).set('Fly-Client-IP', address);
const staff = (address: string, token: string) => via(address).set('Authorization', `Bearer ${token}`);
const post = (address: string, path: string) =>
  request(from(PROXY)).post(path).set('Fly-Client-IP', address).set('content-type', 'application/json').send('{}');
const worker = (address: string, secret: string, path = '/api/internal/phone/events') =>
  post(address, path).set('Authorization', `Bearer ${secret}`);

async function drain(address: string): Promise<void> {
  for (let i = 0; i < LIMIT; i += 1) expect((await via(address)).status).not.toBe(429);
  expect((await via(address)).status).toBe(429);
}

function start(): void {
  setRateLimitStore(new MemoryRateLimitStore());
  app = createApp({ nodeEnv: 'test', auditSinkOverride: () => undefined, rateLimitVerify: verify }) as unknown as Handler;
}

beforeEach(() => {
  vi.stubEnv('RATE_LIMIT_PER_CALLER', 'true');
  vi.stubEnv('FLY_MACHINE_ID', 'test-machine');
  vi.stubEnv('TRUSTED_PROXY', 'loopback');
  vi.stubEnv('WORKER_CONTEXT_SECRET', WORKER_SECRET);
  vi.stubEnv('R1_INTEGRITY_SERVICE_SECRET', WATCHER_SECRET);
  // An hour's window: nothing refills while a test runs.
  vi.stubEnv('RATE_LIMIT_WINDOW_SEC', '3600');
  vi.stubEnv('RATE_LIMIT_IP', String(LIMIT));
  vi.stubEnv('RATE_LIMIT_USER', '8');
  vi.stubEnv('RATE_LIMIT_WORKER', '30');
  vi.stubEnv('RATE_LIMIT_WEBHOOK', '20');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  start();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('one address can use up only its own allowance', () => {
  it('leaves another address, a signed-in person, a voice worker and a webhook untouched', async () => {
    await drain(STRANGER);
    expect((await via(OTHER)).status).toBe(401);
    expect((await staff(OTHER, STAFF_A)).status).not.toBe(429);
    expect((await worker(OTHER, WORKER_SECRET)).status).not.toBe(429);
    expect((await post(OTHER, '/api/integrations/ashby/webhook')).status).not.toBe(429);
  });

  it('leaves all of them untouched even behind the SAME address, as website visitors are', async () => {
    await drain(STRANGER);
    expect((await staff(STRANGER, STAFF_A)).status).not.toBe(429);
    expect((await worker(STRANGER, WORKER_SECRET)).status).not.toBe(429);
    expect((await post(STRANGER, '/api/integrations/ashby/webhook')).status).not.toBe(429);
  });

  it('counts a bearer that does not verify as the address', async () => {
    await drain(STRANGER);
    expect((await staff(STRANGER, 'not.a-real.token-at-all')).status).toBe(429);
  });

  it('gives each signed-in person an own allowance, limited too', async () => {
    for (let i = 0; i < 8; i += 1) expect((await staff(STRANGER, STAFF_A)).status).not.toBe(429);
    expect((await staff(STRANGER, STAFF_A)).status).toBe(429);
    expect((await staff(STRANGER, STAFF_B)).status).not.toBe(429);
  });

  it('a verifier that fails is not an error: the address pays', async () => {
    setRateLimitStore(new MemoryRateLimitStore());
    app = createApp({
      nodeEnv: 'test', auditSinkOverride: () => undefined,
      rateLimitVerify: async () => { throw new Error('keys unavailable'); },
    }) as unknown as Handler;
    expect((await staff(OTHER, STAFF_A)).status).toBe(401);
  });
});

describe('voice workers', () => {
  it('a wrong secret spends the address, and is refused once that is used up', async () => {
    for (let i = 0; i < LIMIT; i += 1) expect((await worker(STRANGER, 'x'.repeat(40))).status).toBe(403);
    expect((await worker(STRANGER, 'x'.repeat(40))).status).toBe(429);
    expect((await worker(STRANGER, WORKER_SECRET)).status).not.toBe(429);
  });

  it('phone, Lexy and the watcher do not spend each other', async () => {
    for (let i = 0; i < 30; i += 1) expect((await worker(OTHER, WORKER_SECRET)).status).not.toBe(429);
    expect((await worker(OTHER, WORKER_SECRET)).status).toBe(429);
    expect((await worker(OTHER, WORKER_SECRET, '/api/internal/r1/usage')).status).not.toBe(429);
    expect((await worker(OTHER, WATCHER_SECRET, '/api/internal/r1/integrity/v1/health')).status).not.toBe(429);
  });

  it('worker-context with the secret skips the strict per-address limit after it; without it does not', async () => {
    vi.stubEnv('RATE_LIMIT_STRICT', '2');
    start();
    const path = '/api/livekit/worker-context';
    for (let i = 0; i < 4; i += 1) expect((await worker(OTHER, WORKER_SECRET, path)).status).not.toBe(429);
    for (let i = 0; i < 2; i += 1) expect((await worker(OTHER, 'x'.repeat(40), path)).status).not.toBe(429);
    expect((await worker(OTHER, 'x'.repeat(40), path)).status).toBe(429);
  });

  it('the secret opens the allowance on worker routes only', async () => {
    await drain(STRANGER);
    expect((await via(STRANGER).set('Authorization', `Bearer ${WORKER_SECRET}`)).status).toBe(429);
  });
});

describe('webhooks', () => {
  const hook = (address: string, name: string) => post(address, `/api/integrations/${name}`);

  it('are limited by service and address', async () => {
    for (let i = 0; i < 20; i += 1) expect((await hook(OTHER, 'recall/webhook')).status).toBe(200);
    expect((await hook(OTHER, 'recall/webhook')).status).toBe(429);
    expect((await hook(OTHER, 'whatsapp/webhook')).status).not.toBe(429);
    expect((await hook(STRANGER, 'recall/webhook')).status).toBe(200);
  });

  it('refused ones (a bad signature or key) are limited more tightly, by address', async () => {
    // The partner surface is dark here, so every call to it is refused (404).
    const refused = (address: string) => post(address, '/api/integrations/ashby-partner/assessment.list');
    for (let i = 0; i < LIMIT; i += 1) expect((await refused(STRANGER)).status).toBe(404);
    expect((await refused(STRANGER)).status).toBe(429);
    expect((await refused(OTHER)).status).toBe(404);
  });

  it('refused ones of one service do not close the others, from the same address', async () => {
    for (let i = 0; i < LIMIT; i += 1) await post(STRANGER, '/api/integrations/ashby-partner/assessment.list');
    expect((await post(STRANGER, '/api/integrations/ashby-partner/assessment.list')).status).toBe(429);
    expect((await hook(STRANGER, 'whatsapp/webhook')).status).not.toBe(429);
    expect((await hook(STRANGER, 'recall/webhook')).status).not.toBe(429);
  });

  it('Recall reaches the API through the website, so refused calls there never close it early', async () => {
    const wrong = () => via(STRANGER, '/api/integrations/recall/realtime');
    for (let i = 0; i < 2 * LIMIT; i += 1) {
      const { status } = await wrong();
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).not.toBe(429);
    }
    expect((await hook(STRANGER, 'recall/realtime')).status).toBe(200);
  });

  it.each(['recall/webhook/', 'Recall/Webhook'])('a webhook URL spelled %s is still a webhook', async (path) => {
    await drain(STRANGER);
    expect((await hook(STRANGER, path)).status).not.toBe(429);
  });

  it('staff routes under the same prefix are not webhooks', async () => {
    await drain(STRANGER);
    expect((await via(STRANGER, '/api/integrations/ashby/mission-control/health')).status).toBe(429);
  });
});

describe('the address', () => {
  const direct = (peer: string, header: string) => request(from(peer)).get('/api/roles').set('Fly-Client-IP', header);

  it.each([
    ['another machine on the private network', 'fdaa:0:1:a7b::3'],
    ['a public peer that is no proxy, on IPv6', '2001:db8::9'],
    ['loopback', '127.0.0.1'],
  ])('a header from %s changes nothing', async (_name, peer) => {
    for (let i = 0; i < LIMIT; i += 1) expect((await direct(peer, `203.0.113.${i + 1}`)).status).toBe(401);
    expect((await direct(peer, '203.0.113.99')).status).toBe(429);
  });

  it('off Fly the header is never read', async () => {
    vi.stubEnv('FLY_MACHINE_ID', '');
    for (let i = 0; i < LIMIT; i += 1) expect((await direct(PROXY, `203.0.113.${i + 1}`)).status).toBe(401);
    expect((await direct(PROXY, '203.0.113.99')).status).toBe(429);
  });

  it('X-Forwarded-For and the other forwarding headers are never read from the proxy', async () => {
    const call = (n: number) => via(STRANGER)
      .set('X-Forwarded-For', `192.0.2.${n}`).set('X-Real-IP', `192.0.2.${n}`).set('X-Vercel-Forwarded-For', `192.0.2.${n}`);
    for (let i = 0; i < LIMIT; i += 1) expect((await call(i)).status).toBe(401);
    expect((await call(99)).status).toBe(429);
  });

  const ip = (peer: string, headers: Record<string, unknown>, reqIp = peer) =>
    getClientIp({ ip: reqIp, socket: { remoteAddress: peer }, headers } as unknown as Request);

  it.each([
    ['IPv4', { 'fly-client-ip': STRANGER }, STRANGER],
    ['IPv4 written as IPv6', { 'fly-client-ip': `::ffff:${STRANGER}` }, STRANGER],
    ['IPv6: one home network is one caller', { 'fly-client-ip': '2001:db8:1:2:aaaa:bbbb:cccc:dddd' }, '2001:db8:1:2::'],
    ['IPv6, short form', { 'fly-client-ip': '2001:db8::7' }, '2001:db8:0:0::'],
    ['no header', {}, PROXY],
    ['not an address', { 'fly-client-ip': 'x' }, PROXY],
    ['a list', { 'fly-client-ip': `${STRANGER}, ${OTHER}` }, PROXY],
  ])('%s', (_name, headers, expected) => {
    expect(ip(PROXY, headers)).toBe(expected);
    expect(ip(`::ffff:${PROXY}`, headers)).toBe(expected);
  });

  it("a loopback call keeps the address the API itself passed on", () => {
    expect(ip('127.0.0.1', { 'fly-client-ip': OTHER }, STRANGER)).toBe(STRANGER);
  });
});

describe('switched off: one limit by socket address, whoever calls', () => {
  it.each(['false', '', 'yes'])('RATE_LIMIT_PER_CALLER=%j', async (value) => {
    vi.stubEnv('RATE_LIMIT_PER_CALLER', value);
    start();
    await drain(STRANGER);
    expect((await via(OTHER)).status).toBe(429);
    expect((await staff(OTHER, STAFF_A)).status).toBe(429);
    expect((await worker(OTHER, WORKER_SECRET)).status).toBe(429);
    expect((await post(OTHER, '/api/integrations/ashby/webhook')).status).toBe(429);
  });
});

describe('the store stays bounded', () => {
  it('keeps the most recently used keys and drops the oldest', () => {
    const store = new MemoryRateLimitStore(3);
    const entry = { tokens: 1, lastRefill: 0 };
    for (const key of ['a', 'b', 'c']) store.set(key, entry);
    store.get('a');
    store.set('d', entry);
    expect([store.get('a'), store.get('b'), store.get('c'), store.get('d')].map(Boolean)).toEqual([true, false, true, true]);
    expect(store.size()).toBe(3);
  });

  it('takes a quarter of a million new addresses quickly', () => {
    const store = new MemoryRateLimitStore(100_000);
    const started = performance.now();
    for (let i = 0; i < 250_000; i += 1) store.set(`k${i}`, { tokens: 1, lastRefill: 0 });
    expect(store.size()).toBeLessThanOrEqual(100_000);
    expect(store.size()).toBeGreaterThan(98_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('forgets keys nobody used for over an hour, without waiting to be full', () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryRateLimitStore();
      for (let i = 0; i < 100; i += 1) store.set(`old${i}`, { tokens: 1, lastRefill: 0 });
      vi.advanceTimersByTime(61 * 60_000);
      store.set('new', { tokens: 1, lastRefill: 0 });
      expect(store.size()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
