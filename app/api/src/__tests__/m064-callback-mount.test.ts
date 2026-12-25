/**
 * M064 R14: the call-back line's router inside the REAL app (`createApp()`).
 *
 * Proves the mount sits ABOVE the authentication middleware: with the switch on
 * a wrong key gets the router's empty 404 (never the staff 401, never Express's
 * HTML page); with the switch off every route answers the router's 503. No
 * database call is made in either case (spied on the service-role client). The
 * Plivo bounce receiver beside it is untouched.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { supabase } from '../lib/supabase.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';

const MOUNT = '/api/integrations/plivo-callback';
const NAMES = [
  'PLIVO_CALLBACK_ENABLED', 'PLIVO_CALLBACK_URL_KEY', 'PLIVO_CALLBACK_BASE_URL',
  'PLIVO_CALLBACK_AUDIO_BASE_URL', 'PLIVO_AUTH_TOKEN', 'PHONE_BOUNCE_MODE',
] as const;
// Built from parts (the secret scanner): 43 characters of the key grammar.
const PATH_SECRET = 'Q'.repeat(22) + 'w'.repeat(21);
const OTHER_SAME_LENGTH = 'Z'.repeat(43);
const ROUTES = ['answer', 'digits', 'hangup'] as const;

function switchOn(): void {
  process.env.PLIVO_CALLBACK_ENABLED = 'on';
  process.env.PLIVO_CALLBACK_URL_KEY = PATH_SECRET;
  process.env.PLIVO_CALLBACK_BASE_URL = 'https://callback.example.test/api/integrations/plivo-callback';
}

describe('createApp(): the call-back line is mounted before authentication (R14)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
    for (const name of NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('switch on, wrong key (same length, other length): 404 with an empty body, not 401, not HTML; no database call', async () => {
    switchOn();
    const from = vi.spyOn(supabase, 'from');
    const rpc = vi.spyOn(supabase, 'rpc');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    for (const key of [OTHER_SAME_LENGTH, 'short']) {
      for (const route of ROUTES) {
        const res = await request(app).post(`${MOUNT}/${key}/${route}`).type('form')
          .send({ CallUUID: '6a000000-0000-4000-8000-0000000000dd' });
        expect(res.status, `${route}`).toBe(404);
        expect(res.text, `${route}`).toBe('');
        expect(String(res.headers['content-type'] ?? ''), `${route}`).not.toMatch(/html/);
      }
    }
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('switch on: any other path or method under the prefix is the same empty 404, never the staff 401', async () => {
    switchOn();
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    for (const res of [
      await request(app).get(`${MOUNT}/${PATH_SECRET}/answer`),
      await request(app).post(`${MOUNT}/${PATH_SECRET}/other`).send({}),
      await request(app).post(`${MOUNT}`).send({}),
      await request(app).get(`${MOUNT}/x`),
    ]) {
      expect(res.status).toBe(404);
      expect(res.text).toBe('');
    }
  });

  it('switch on, the right key: the route itself answers (a bad CallUUID gets the goodbye XML, no store call)', async () => {
    switchOn();
    const rpc = vi.spyOn(supabase, 'rpc');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    const res = await request(app).post(`${MOUNT}/${PATH_SECRET}/answer`).type('form').send({ CallUUID: 'not-a-uuid' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.text).toMatch(/^<Response>[\s\S]*<Hangup\/><\/Response>$/);
    const ack = await request(app).post(`${MOUNT}/${PATH_SECRET}/hangup`).type('form').send({ CallUUID: 'not-a-uuid' });
    expect(ack.status).toBe(200);
    expect(ack.body).toEqual({ ok: true });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('switch off (the shipped default): every route answers 503 plivo_callback_disabled with no database call', async () => {
    const from = vi.spyOn(supabase, 'from');
    const rpc = vi.spyOn(supabase, 'rpc');
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    for (const key of [PATH_SECRET, OTHER_SAME_LENGTH]) {
      for (const route of ROUTES) {
        const res = await request(app).post(`${MOUNT}/${key}/${route}`).type('form').send({ CallUUID: 'x' });
        expect(res.status, route).toBe(503);
        expect(res.body, route).toEqual({ ok: false, error: 'plivo_callback_disabled' });
      }
    }
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('switch on but the key or base URL invalid: still 503', async () => {
    switchOn();
    process.env.PLIVO_CALLBACK_BASE_URL = 'http://not-https.example.test';
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    const res = await request(app).post(`${MOUNT}/${PATH_SECRET}/answer`).type('form').send({});
    expect(res.status).toBe(503);
  });

  it('the Plivo bounce receiver beside it is untouched (its own 503 while bounce mode is off)', async () => {
    switchOn();
    const app = createApp({ nodeEnv: 'test', auditSinkOverride: async () => undefined });
    const res = await request(app).post('/api/integrations/plivo/answer').type('form').send({});
    expect(res.status).toBe(503);
    expect(res.body?.error).toBe('plivo_webhook_disabled');
  });
});
